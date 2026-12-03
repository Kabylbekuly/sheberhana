import { test } from "node:test";
import assert from "node:assert/strict";
import { topicCode } from "@sheberhana/shared";
import type { RoomMessage, Topic } from "@sheberhana/shared";
import { messageView, topicView } from "../src/api/rooms.ts";
import { addMessage, createTopic, listMessages, listTopics, moveTopic } from "../src/db/rooms.ts";
import { topicTelegram } from "../src/rooms/telegram-bridge-db.ts";
import { EDITED_MARK } from "../src/rooms/telegram-bridge.ts";
import { BOT_TOKEN, GROUP, STRANGER, TESTER, setupBridge } from "./rooms-telegram-bridge-fake.ts";

// SPR-45-SERVER-TG_ROOM_BRIDGE: мост группы Telegram и чата проекта на поддельном Bot API.

type Ctx = Awaited<ReturnType<typeof setupBridge>>;
const T = "2026-12-01 12:00:00";

function emitTopic(ctx: Ctx, t: Topic): void {
  ctx.bus.emit({ type: "room.topic", project_id: ctx.pid, room_id: ctx.room.id, topic: topicView(t) });
}
function emitMessage(ctx: Ctx, m: RoomMessage, num: number | null): void {
  ctx.bus.emit({ type: "room.message", project_id: ctx.pid, room_id: ctx.room.id, topic_num: num, message: messageView(m) });
}
/** Тема с сайта (как POST …/room/topics): запись и событие. */
async function siteTopic(ctx: Ctx, title: string, kind: Topic["kind"] = "case"): Promise<Topic> {
  const t = createTopic(ctx.db, { room_id: ctx.room.id, kind, title, author: "owner", time: T });
  emitTopic(ctx, t);
  await ctx.flush();
  return t;
}
/** Сообщение агента-аналитика (как ход агента): запись и событие. */
async function agentSays(ctx: Ctx, t: Topic | null, text: string, replyTo: number | null = null): Promise<RoomMessage> {
  const m = addMessage(ctx.db, `agent:${ctx.agent.id}`, { room_id: ctx.room.id, topic_id: t?.id ?? null, text, reply_to: replyTo, time: T });
  emitMessage(ctx, m, t?.num ?? null);
  await ctx.flush();
  return m;
}
const tgMessages = (ctx: Ctx) => ctx.db.prepare("SELECT * FROM room_messages WHERE source = 'telegram' ORDER BY id").all() as Record<string, unknown>[];

test("форум: сообщение тестировщика в теме форума → в теме sheberhana; ответ агента → в ту же тему форума с подписью роли", async () => {
  const ctx = await setupBridge({ forum: true });
  try {
    const t = await siteTopic(ctx, "Не работает авторизация");
    const created = ctx.tg.of("createForumTopic");
    assert.equal(created.length, 1);
    assert.equal(created[0]!.body.name, `${topicCode(t)} · Не работает авторизация`);
    const thread = topicTelegram(ctx.db, t.id)!.thread;
    assert.equal(thread, 50);

    // тестировщик пишет в теме форума
    const u = await ctx.say(TESTER, "Кнопка «Войти» ничего не делает", { is_topic_message: true, message_thread_id: thread });
    const rows = tgMessages(ctx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.topic_id, t.id);
    assert.equal(rows[0]!.author, "Айгерим");
    assert.equal(rows[0]!.external_id, `${GROUP}:${u.message!.message_id}`);
    // пришедшее из Telegram обратно в группу не уходит
    assert.equal(ctx.tg.of("sendMessage").length, 0);

    // агент отвечает на сайте на сообщение тестировщика
    const agentMsg = await agentSays(ctx, t, "Проверю **журнал** входа", Number(rows[0]!.id));
    const sent = ctx.tg.of("sendMessage");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.body.message_thread_id, thread);
    assert.equal(sent[0]!.body.parse_mode, "HTML");
    assert.match(String(sent[0]!.body.text), /^🤖 <b>Аналитик · Sonnet:<\/b>\nПроверю <b>журнал<\/b> входа$/);
    assert.deepEqual(sent[0]!.body.reply_parameters, { message_id: u.message!.message_id, allow_sending_without_reply: true });

    // тестировщик отвечает (reply) на сообщение агента → reply_to на сообщение агента в чате
    const agentTg = 1000;
    await ctx.say(TESTER, "Спасибо", { is_topic_message: true, message_thread_id: thread, reply_to_message: { message_id: agentTg } });
    const last = tgMessages(ctx).at(-1)!;
    assert.equal(last.reply_to, agentMsg.id);
    assert.equal(last.topic_id, t.id);

    // General форума → общий чат
    await ctx.say(TESTER, "Всем привет");
    assert.equal(tgMessages(ctx).at(-1)!.topic_id, null);
  } finally {
    await ctx.cleanup();
  }
});

test("/баг открывает обращение и тему форума; закрытие обращения закрывает тему форума", async () => {
  const ctx = await setupBridge({ forum: true });
  try {
    const seen: string[] = [];
    ctx.bus.on((e) => void (e.type === "room.topic" && seen.push(e.topic.code)));
    const bug = await ctx.say(TESTER, "/баг Не работает вход");
    await ctx.flush();
    // повторная доставка команды — вторая тема не открывается
    await ctx.channel.handleUpdate(bug);
    await ctx.flush();
    const topics = listTopics(ctx.db, ctx.room.id);
    assert.equal(topics.length, 1);
    const t = topics[0]!;
    assert.equal(t.kind, "case");
    assert.equal(t.title, "Не работает вход");
    assert.equal(t.author, "Айгерим");
    assert.deepEqual(seen, ["BUG-1"]);
    // текст команды — первое сообщение темы (не уходит обратно в группу)
    assert.equal(tgMessages(ctx).length, 1);
    assert.equal(tgMessages(ctx)[0]!.topic_id, t.id);
    assert.equal(ctx.tg.of("sendMessage").length, 1);
    assert.equal(ctx.tg.of("createForumTopic")[0]!.body.name, "BUG-1 · Не работает вход");
    const thread = topicTelegram(ctx.db, t.id)!.thread;
    // ответ на команду — со ссылкой на тему форума
    const answer = String(ctx.tg.of("sendMessage").at(-1)!.body.text);
    assert.match(answer, /Открыта тема <a href="https:\/\/t\.me\/c\/1234567\/50">BUG-1 · Не работает вход<\/a>/);

    // /темы — список открытых со ссылками
    const list = await ctx.say(TESTER, "/темы");
    await ctx.flush();
    const answers = ctx.tg.of("sendMessage").length;
    await ctx.channel.handleUpdate(list);
    await ctx.flush();
    assert.equal(ctx.tg.of("sendMessage").length, answers);
    assert.match(String(ctx.tg.of("sendMessage").at(-1)!.body.text), /BUG-1 · Не работает вход<\/a> — <i>signal<\/i>/);

    // закрытие обращения (разбор → не баг)
    moveTopic(ctx.db, t.id, "triage", "owner", T);
    const closed = moveTopic(ctx.db, t.id, "closed", "owner", T, "не баг");
    emitTopic(ctx, closed);
    await ctx.flush();
    const close = ctx.tg.of("closeForumTopic");
    assert.equal(close.length, 1);
    assert.deepEqual(close[0]!.body, { chat_id: GROUP, message_thread_id: thread });
    assert.equal(topicTelegram(ctx.db, t.id)!.closed, true);
    // повторное событие той же закрытой темы — без второго закрытия
    emitTopic(ctx, closed);
    await ctx.flush();
    assert.equal(ctx.tg.of("closeForumTopic").length, 1);

    // пустая команда — подсказка, темы нет
    await ctx.say(TESTER, "/вопрос");
    await ctx.flush();
    assert.match(String(ctx.tg.of("sendMessage").at(-1)!.body.text), /Нужен текст: \/вопрос/);
    assert.equal(listTopics(ctx.db, ctx.room.id).length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("группа без форума: заголовок темы, ответ на заголовок попадает в тему, ответ агента — reply на заголовок", async () => {
  const ctx = await setupBridge({ forum: false });
  try {
    const t = await siteTopic(ctx, "Онбординг", "discussion");
    assert.equal(ctx.tg.of("createForumTopic").length, 0);
    const header = ctx.tg.of("sendMessage")[0]!;
    assert.match(String(header.body.text), /📌 <b>T-1 · Онбординг<\/b>/);
    const headerId = topicTelegram(ctx.db, t.id)!.thread;
    assert.equal(headerId, 1000);

    await ctx.say(TESTER, "Предлагаю короче анкету", { reply_to_message: { message_id: headerId } });
    assert.equal(tgMessages(ctx).at(-1)!.topic_id, t.id);
    // без ответа — общий чат
    await ctx.say(TESTER, "Не по теме");
    assert.equal(tgMessages(ctx).at(-1)!.topic_id, null);

    await agentSays(ctx, t, "Соберу предложения");
    const sent = ctx.tg.of("sendMessage").at(-1)!;
    assert.equal(sent.body.message_thread_id, undefined);
    assert.deepEqual(sent.body.reply_parameters, { message_id: headerId, allow_sending_without_reply: true });

    // ответ на сообщение агента (а не на заголовок) — тоже в тему
    await ctx.say(TESTER, "Согласна", { reply_to_message: { message_id: 1001 } });
    assert.equal(tgMessages(ctx).at(-1)!.topic_id, t.id);

    // закрытие — пометка в заголовке
    const dropped = moveTopic(ctx.db, t.id, "dropped", "owner", T);
    emitTopic(ctx, dropped);
    await ctx.flush();
    const edit = ctx.tg.of("editMessageText").at(-1)!;
    assert.equal(edit.body.message_id, headerId);
    assert.match(String(edit.body.text), /^✓ <s>T-1 · Онбординг<\/s>/);
  } finally {
    await ctx.cleanup();
  }
});

test("повторная доставка того же update не создаёт дубликат; правка — текст с пометкой; незнакомец не пишется", async () => {
  const ctx = await setupBridge({ forum: true });
  try {
    const u = await ctx.say(TESTER, "Первое");
    await ctx.channel.handleUpdate(u);
    await ctx.channel.handleUpdate(u);
    assert.equal(tgMessages(ctx).length, 1);

    await ctx.channel.handleUpdate({ update_id: 900, edited_message: { ...u.message!, text: "Первое, исправлено" } });
    const m = listMessages(ctx.db, ctx.room.id, { topic_id: null }).at(-1)!;
    assert.equal(m.text, `Первое, исправлено\n\n${EDITED_MARK}`);
    assert.ok((ctx.db.prepare("SELECT edited FROM room_messages WHERE id = ?").get(m.id) as { edited: string }).edited);

    await ctx.say(STRANGER, "Я тут случайно");
    await ctx.channel.handleUpdate({ update_id: 901, edited_message: { ...u.message!, from: { id: STRANGER }, text: "взлом" } });
    assert.equal(tgMessages(ctx).length, 1);
    assert.equal(listMessages(ctx.db, ctx.room.id, { topic_id: null }).at(-1)!.text, `Первое, исправлено\n\n${EDITED_MARK}`);
  } finally {
    await ctx.cleanup();
  }
});

test("429: повтор после retry_after; не больше 20 сообщений в минуту в группу", async () => {
  const ctx = await setupBridge({ forum: true });
  try {
    ctx.tg.rateLimit("sendMessage", 1, 3);
    await agentSays(ctx, null, "Привет группе");
    const sends = ctx.tg.of("sendMessage");
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[0]!.body, sends[1]!.body);
    assert.deepEqual(ctx.sleeps, [3000]);
    // сообщение в чате записано независимо от доставки
    assert.equal(listMessages(ctx.db, ctx.room.id, { topic_id: null }).length, 1);

    ctx.sleeps.length = 0;
    for (let i = 0; i < 25; i++) {
      const m = addMessage(ctx.db, `agent:${ctx.agent.id}`, { room_id: ctx.room.id, text: `сообщение ${i}`, time: T });
      emitMessage(ctx, m, null);
    }
    await ctx.flush();
    assert.equal(ctx.tg.of("sendMessage").length, 27);
    // в окне минуты уже было 2 отправки: 18 сразу, дальше — ждать окна
    assert.ok(ctx.sleeps.length > 0);
    assert.ok(ctx.sleeps.every((ms) => ms > 0 && ms <= 60_000));
  } finally {
    await ctx.cleanup();
  }
});

test("токен бота, токен сервиса, ~/.sheberhana и .env в тексте агента в группу не уходят", async () => {
  const ctx = await setupBridge({ forum: true });
  try {
    await agentSays(
      ctx,
      null,
      [
        `Токен бота: ${BOT_TOKEN}`,
        "Сервис: service-token-abcdef",
        "Файл: ~/.sheberhana/token и /Users/owner/.sheberhana/sheberhana.db",
        "TELEGRAM_BOT_TOKEN=999999:abc",
        "<script>alert(1)</script>",
      ].join("\n"),
    );
    const text = ctx.tg.of("sendMessage").map((c) => String(c.body.text)).join("\n");
    assert.ok(!text.includes(BOT_TOKEN));
    assert.ok(!text.includes("AAFakeTokenForTestsOnly"));
    assert.ok(!text.includes("service-token-abcdef"));
    assert.ok(!text.includes(".sheberhana"));
    assert.ok(!text.includes("999999:abc"));
    assert.ok(!text.includes("<script>"));
    assert.match(text, /&lt;script&gt;/);
    assert.match(text, /TELEGRAM_BOT_TOKEN=\[скрыто\]/);
  } finally {
    await ctx.cleanup();
  }
});

test("тема, открытая до связи, выводится в форум при первом сообщении; системное — курсивом", async () => {
  const ctx = await setupBridge({ forum: true });
  try {
    const t = createTopic(ctx.db, { room_id: ctx.room.id, kind: "question", title: "Где логи?", author: "owner", time: T });
    const moved = moveTopic(ctx.db, t.id, "answered", "owner", T);
    const sys = listMessages(ctx.db, ctx.room.id, { topic_id: t.id }).at(-1)!;
    emitMessage(ctx, sys, moved.num);
    await ctx.flush();
    assert.equal(ctx.tg.of("createForumTopic").length, 1);
    const sent = ctx.tg.of("sendMessage").at(-1)!;
    assert.equal(sent.body.message_thread_id, topicTelegram(ctx.db, t.id)!.thread);
    assert.equal(sent.body.text, "<i>статус: open → answered</i>");
  } finally {
    await ctx.cleanup();
  }
});
