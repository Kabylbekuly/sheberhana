import { test } from "node:test";
import assert from "node:assert/strict";
import type { RoomMessage, Topic } from "@sheberhana/shared";
import { messageView, topicView } from "../src/api/rooms.ts";
import { createBoard } from "../src/core/board.ts";
import { addMessage, addProposal, createTopic, getTopic, listMessages, listVotes, moveTopic, updateTopic } from "../src/db/rooms.ts";
import { insertPlan } from "../src/db/plans.ts";
import { getTask } from "../src/db/tasks.ts";
import type { TgUpdate } from "../src/notify/telegram.ts";
import { formatVerdictProposal } from "../src/rooms/agent-actions.ts";
import { caseTask } from "../src/rooms/case.ts";
import { formatConclusion } from "../src/rooms/discussion-actions.ts";
import { NO_MEMBER, NO_RIGHTS, STALE } from "../src/rooms/telegram-buttons-act.ts";
import { formatButtonData, parseButtonData } from "../src/rooms/telegram-buttons-cards.ts";
import { createTelegramButtons } from "../src/rooms/telegram-buttons.ts";
import { topicTelegram } from "../src/rooms/telegram-bridge-db.ts";
import { createRoomTelegramRouter } from "../src/rooms/telegram-router.ts";
import { STRANGER, TESTER, setupBridge } from "./rooms-telegram-bridge-fake.ts";

// SPR-45-SERVER-TG_ROOM_BUTTONS: кнопки чата команды в группе Telegram на поддельном Bot API —
// карточки по событиям, нажатия с проверкой прав, ответы на просьбы бота (✗, 👎, «Доработать»).

const OWNER = 42;
const T = "2026-12-01 12:00:00";

async function setup() {
  const ctx = await setupBridge({ forum: true });
  const board = createBoard({ db: ctx.db, bus: ctx.bus });
  // владелец в Telegram — тот, кто привязал уведомления; здесь подставляем его id
  const api = { callApi: <R>(m: string, b: Record<string, unknown>) => ctx.channel.callApi<R>(m, b), identity: () => ({ ...ctx.channel.identity(), owner_user_id: OWNER }) };
  const plans: string[] = [];
  const buttons = createTelegramButtons({
    db: ctx.db,
    bus: ctx.bus,
    board,
    api,
    outbox: ctx.outbox,
    now: () => new Date("2026-12-01T12:00:00"),
    log: (m) => ctx.logs.push(m),
    startQuickTask: async (pid, data) => {
      plans.push(data.text);
      return insertPlan(ctx.db, { project_id: pid, goal: data.text, engine: "claude", max_turns: 10, created: T });
    },
  });
  ctx.channel.setRoomHook(
    createRoomTelegramRouter({
      db: ctx.db,
      api,
      onMessage: async (room, from, msg) => {
        if (!(await buttons.onReply(room, from, msg))) await ctx.bridge.onMessage(room, from, msg);
      },
      onCallback: buttons.onCallback,
    }),
  );

  const emitTopic = async (t: Topic) => {
    ctx.bus.emit({ type: "room.topic", project_id: ctx.pid, room_id: ctx.room.id, topic: topicView(getTopic(ctx.db, t.id)!) });
    await ctx.flush();
  };
  const emitMessage = async (m: RoomMessage, t: Topic) => {
    ctx.bus.emit({ type: "room.message", project_id: ctx.pid, room_id: ctx.room.id, topic_num: t.num, message: messageView(m) });
    await ctx.flush();
  };
  /** Карточки с кнопками: id сообщения (поддельный API считает с 1000 по порядку sendMessage), текст, callback_data. */
  const cards = () =>
    ctx.tg
      .of("sendMessage")
      .map((c, i) => ({ id: 1000 + i, body: c.body }))
      .filter((c) => {
        const kb = (c.body.reply_markup as { inline_keyboard?: { callback_data: string }[][] } | undefined)?.inline_keyboard;
        return Array.isArray(kb) && kb.length > 0;
      })
      .map((c) => ({
        id: c.id,
        text: String(c.body.text),
        thread: c.body.message_thread_id as number | undefined,
        data: (c.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard.flat().map((b) => b.callback_data),
      }));
  const lastCard = () => cards().at(-1)!;
  /** Просьбы бота ответить (force_reply): id сообщения. */
  const asks = () =>
    ctx.tg
      .of("sendMessage")
      .map((c, i) => ({ id: 1000 + i, body: c.body }))
      .filter((c) => (c.body.reply_markup as { force_reply?: boolean } | undefined)?.force_reply === true);
  let cb = 1;
  /** Нажатие кнопки data на карточке; текст карточки — как его вернул бы Telegram (последняя правка). */
  const press = async (from: number, card: { id: number; text: string; thread?: number | undefined }, data: string) => {
    const edits = ctx.tg.of("editMessageText").filter((c) => c.body.message_id === card.id);
    const text = edits.length > 0 ? String(edits.at(-1)!.body.text) : card.text;
    const u: TgUpdate = {
      update_id: 5000 + cb,
      callback_query: {
        id: `cb${cb++}`,
        from: { id: from, first_name: "x" },
        data,
        message: { message_id: card.id, chat: ctx.chat, text, ...(card.thread !== undefined ? { is_topic_message: true, message_thread_id: card.thread } : {}) },
      },
    };
    await ctx.channel.handleUpdate(u);
    await ctx.flush();
    return String(ctx.tg.of("answerCallbackQuery").at(-1)!.body.text);
  };
  const lastEdit = () => ctx.tg.of("editMessageText").at(-1)!.body;
  const caseTopic = (author: string, status: "signal" | "triage" | "retest") => {
    const t = createTopic(ctx.db, { room_id: ctx.room.id, kind: "case", title: "Не сохраняется профиль", author, time: T });
    if (status !== "signal") moveTopic(ctx.db, t.id, "triage", "owner", T);
    if (status === "retest") {
      moveTopic(ctx.db, t.id, "fixing", "owner", T);
      moveTopic(ctx.db, t.id, "retest", "owner", T);
    }
    return getTopic(ctx.db, t.id)!;
  };
  const discussion = (author: string, status: "ideas" | "conclusion") => {
    const t = createTopic(ctx.db, { room_id: ctx.room.id, kind: "discussion", title: "Онбординг", author, time: T });
    moveTopic(ctx.db, t.id, "ideas", "owner", T);
    if (status === "conclusion") {
      moveTopic(ctx.db, t.id, "converge", "owner", T);
      updateTopic(ctx.db, t.id, { conclusion: formatConclusion({ decided: "Три шага", rejected: "", open: "", next: "Сделать три шага" }) }, T);
      moveTopic(ctx.db, t.id, "conclusion", "owner", T);
    }
    return getTopic(ctx.db, t.id)!;
  };
  const cleanup = async () => {
    buttons.dispose();
    await ctx.cleanup();
  };
  return { ...ctx, board, buttons, plans, emitTopic, emitMessage, cards, lastCard, asks, press, lastEdit, caseTopic, discussion, cleanup };
}

const keyboardOf = (body: Record<string, unknown>) => (body.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard;
const texts = (s: Awaited<ReturnType<typeof setup>>, t: Topic) => listMessages(s.db, s.room.id, { topic_id: t.id, limit: 100 }).map((m) => m.text);

test("callback_data: короткие, разбираются обратно, чужое — null", () => {
  const raw = formatButtonData({ op: "wg", id: 123456, arg: "2" });
  assert.equal(raw, "wg:123456:2");
  assert.ok(raw.length <= 64);
  assert.deepEqual(parseButtonData(raw), { op: "wg", id: 123456, arg: "2" });
  assert.deepEqual(parseButtonData("p+:7"), { op: "p+", id: 7 });
  for (const bad of ["", "m:5", "h", "rk:0", "rk:abc", "zz:1", `rk:1:${"x".repeat(70)}`]) assert.equal(parseButtonData(bad), null, bad);
});

test("перепроверка ✓: карточка в теме форума, автор сигнала жмёт «Работает» → closed, итог в сообщении, кнопки убраны; повтор — без изменений", async () => {
  const s = await setup();
  try {
    const t = s.caseTopic("Айгерим", "retest");
    await s.emitTopic(t);
    const card = s.lastCard();
    assert.match(card.text, /исправление влито\. Айгерим, проверьте — работает\?/);
    assert.equal(card.thread, topicTelegram(s.db, t.id)!.thread);
    assert.deepEqual(card.data, [`rk:${t.id}`, `rf:${t.id}`]);

    assert.equal(await s.press(TESTER, card, `rk:${t.id}`), "Проверено: обращение закрыто.");
    assert.equal(getTopic(s.db, t.id)!.status, "closed");
    const edit = s.lastEdit();
    assert.equal(edit.message_id, card.id);
    assert.match(String(edit.text), /\n\n✓ Проверено — Айгерим, 12:00$/);
    assert.deepEqual(keyboardOf(edit), []);

    // повторное (устаревшее) нажатие: ничего не меняется
    const edits = s.tg.of("editMessageText").length;
    assert.equal(await s.press(TESTER, card, `rk:${t.id}`), STALE);
    assert.equal(getTopic(s.db, t.id)!.status, "closed");
    assert.equal(s.tg.of("editMessageText").length, edits);
  } finally {
    await s.cleanup();
  }
});

test("перепроверка ✗: бот просит ответ, ответ с текстом → retest_fail с этим текстом; ответ в чат не пишется", async () => {
  const s = await setup();
  try {
    const t = s.caseTopic("owner", "retest");
    await s.emitTopic(t);
    const card = s.lastCard();
    // тестировщик (не автор) тоже может перепроверять
    assert.match(await s.press(TESTER, card, `rf:${t.id}`), /что не так/);
    assert.equal(getTopic(s.db, t.id)!.status, "retest");
    const ask = s.asks().at(-1)!;
    assert.equal(ask.body.message_thread_id, card.thread);
    assert.deepEqual(ask.body.reply_parameters, { message_id: card.id, allow_sending_without_reply: true });

    // чужой ответ на просьбу — обычное сообщение, а не результат перепроверки
    await s.say(OWNER, "Посмотрю тоже", { is_topic_message: true, message_thread_id: card.thread, reply_to_message: { message_id: ask.id } });
    assert.equal(getTopic(s.db, t.id)!.status, "retest");

    await s.say(TESTER, "Аватар всё ещё не сохраняется", { is_topic_message: true, message_thread_id: card.thread, reply_to_message: { message_id: ask.id } });
    const after = getTopic(s.db, t.id)!;
    assert.equal(after.status, "fixing");
    assert.equal(after.attempts, 1);
    assert.ok(texts(s, t).includes("✗ перепроверка не прошла: Аватар всё ещё не сохраняется"));
    // ответ с причиной забран кнопкой: в чат из Telegram он не записан
    const tgRows = s.db.prepare("SELECT text FROM room_messages WHERE source = 'telegram'").all() as { text: string }[];
    assert.ok(!tgRows.some((r) => r.text.includes("Аватар")));
    const edit = s.lastEdit();
    assert.equal(edit.message_id, card.id);
    assert.match(String(edit.text), /✗ Не работает — Айгерим, 12:00: Аватар всё ещё не сохраняется$/);
    assert.deepEqual(keyboardOf(edit), []);
  } finally {
    await s.cleanup();
  }
});

test("«Беру в разбор»: незнакомец и тестировщик не могут, владелец берёт", async () => {
  const s = await setup();
  try {
    const t = s.caseTopic("Айгерим", "signal");
    await s.emitTopic(t);
    const card = s.lastCard();
    assert.match(card.text, /новый сигнал от Айгерим/);
    assert.equal(await s.press(STRANGER, card, `tk:${t.id}`), NO_MEMBER);
    assert.equal(await s.press(TESTER, card, `tk:${t.id}`), NO_RIGHTS);
    assert.equal(getTopic(s.db, t.id)!.status, "signal");
    assert.equal(s.tg.of("editMessageText").length, 0);

    assert.equal(await s.press(OWNER, card, `tk:${t.id}`), "Взято в разбор.");
    const after = getTopic(s.db, t.id)!;
    assert.equal(after.status, "triage");
    assert.equal(after.owner, "owner");
    assert.match(String(s.lastEdit().text), /🔎 Взято в разбор — Владелец, 12:00$/);
    assert.deepEqual(keyboardOf(s.lastEdit()), []);
  } finally {
    await s.cleanup();
  }
});

test("предложение агента «не баг»: «Согласен» — только владелец → closed; «Нет» на дубликат → остаётся в разборе", async () => {
  const s = await setup();
  try {
    const t = s.caseTopic("Айгерим", "triage");
    await s.emitTopic(t);
    const m = addMessage(s.db, `agent:${s.agent.id}`, { room_id: s.room.id, topic_id: t.id, kind: "action", text: formatVerdictProposal({ verdict: "not_a_bug", reason: "так задумано" }), time: T });
    await s.emitMessage(m, t);
    const card = s.lastCard();
    assert.match(card.text, /Предложение разбора .*закрыть как «не баг»/);
    assert.deepEqual(card.data, [`va:${m.id}`, `vn:${m.id}`]);
    assert.equal(await s.press(TESTER, card, `va:${m.id}`), NO_RIGHTS);
    assert.equal(getTopic(s.db, t.id)!.status, "triage");

    assert.equal(await s.press(OWNER, card, `va:${m.id}`), "Закрыто как «не баг».");
    assert.equal(getTopic(s.db, t.id)!.status, "closed");
    assert.ok(texts(s, t).some((x) => /не баг: так задумано/.test(x)));
    assert.match(String(s.lastEdit().text), /✓ Согласовано — Владелец, 12:00: не баг$/);

    // дубликат → «Нет»
    const orig = s.caseTopic("owner", "signal");
    const dup = s.caseTopic("Айгерим", "triage");
    const m2 = addMessage(s.db, `agent:${s.agent.id}`, { room_id: s.room.id, topic_id: dup.id, kind: "action", text: formatVerdictProposal({ verdict: "duplicate", of: orig.num, reason: "" }, orig), time: T });
    await s.emitMessage(m2, dup);
    const card2 = s.lastCard();
    assert.equal(await s.press(OWNER, card2, `vn:${m2.id}`), "Предложение отклонено.");
    assert.equal(getTopic(s.db, dup.id)!.status, "triage");
    assert.ok(texts(s, dup).includes("предложение разбора отклонено"));
    assert.match(String(s.lastEdit().text), /✗ Отклонено — Владелец, 12:00$/);
  } finally {
    await s.cleanup();
  }
});

test("черновик задачи «В работу»: тестировщик не может, владелец снимает черновик", async () => {
  const s = await setup();
  try {
    const t = s.caseTopic("Айгерим", "triage");
    const { task } = caseTask({ db: s.db, board: s.board }, t.id, "owner", { title: "Починить сохранение профиля" }, T);
    assert.equal(task.status, "draft");
    await s.emitTopic(t);
    const card = s.lastCard();
    assert.ok(card.text.includes(task.id));
    assert.deepEqual(card.data, [`wg:${t.id}:0`]);
    // ещё одно событие темы — карточка не повторяется
    await s.emitTopic(t);
    assert.equal(s.cards().length, 1);

    assert.equal(await s.press(TESTER, card, `wg:${t.id}:0`), NO_RIGHTS);
    assert.equal(getTask(s.db, s.pid, task.id)!.status, "draft");
    assert.equal(await s.press(STRANGER, card, `wg:${t.id}:0`), NO_MEMBER);

    assert.equal(await s.press(OWNER, card, `wg:${t.id}:0`), `${task.id} — в работе.`);
    assert.equal(getTask(s.db, s.pid, task.id)!.status, "new");
    assert.match(String(s.lastEdit().text), /▶️ В работе — Владелец, 12:00$/);
    assert.deepEqual(keyboardOf(s.lastEdit()), []);
    assert.equal(await s.press(OWNER, card, `wg:${t.id}:0`), STALE);
  } finally {
    await s.cleanup();
  }
});

test("голоса за предложение: 👍 сразу, повтор без изменений; 👎 без причины не засчитывается, с причиной — да", async () => {
  const s = await setup();
  try {
    const t = s.discussion("owner", "ideas");
    const p = addProposal(s.db, { topic_id: t.id, author: `agent:${s.agent.id}`, title: "Три шага", body: "Приветствие, тур, задача", time: T });
    const m = addMessage(s.db, `agent:${s.agent.id}`, { room_id: s.room.id, topic_id: t.id, kind: "action", text: `предложение П-${p.num} · ${p.title}`, time: T });
    await s.emitMessage(m, t);
    const card = s.lastCard();
    assert.match(card.text, /П-1 «Три шага»/);
    assert.deepEqual(card.data, [`p+:${p.id}`, `p-:${p.id}`]);

    assert.equal(await s.press(STRANGER, card, `p+:${p.id}`), NO_MEMBER);
    assert.equal(await s.press(TESTER, card, `p+:${p.id}`), "👍 учтён.");
    assert.deepEqual(listVotes(s.db, p.id).map((v) => [v.voter, v.value]), [["Айгерим", 1]]);
    assert.match(String(s.lastEdit().text), /Голоса: 👍 1 · 👎 0$/);
    // голосуют многие: кнопки остаются
    assert.equal(keyboardOf(s.lastEdit()).length, 1);
    const edits = s.tg.of("editMessageText").length;
    assert.equal(await s.press(TESTER, card, `p+:${p.id}`), "Ваш голос уже учтён.");
    assert.equal(s.tg.of("editMessageText").length, edits);

    // 👎 владельца: сначала без причины — голоса нет
    assert.match(await s.press(OWNER, card, `p-:${p.id}`), /нужна причина/);
    assert.equal(listVotes(s.db, p.id).length, 1);
    const ask = s.asks().at(-1)!;
    await s.say(OWNER, "", { caption: "", is_topic_message: true, message_thread_id: card.thread, reply_to_message: { message_id: ask.id } });
    assert.equal(listVotes(s.db, p.id).length, 1);
    assert.match(String(s.tg.of("sendMessage").at(-1)!.body.text), /Нужен ответ текстом/);

    await s.say(OWNER, "Тур дорогой", { is_topic_message: true, message_thread_id: card.thread, reply_to_message: { message_id: ask.id } });
    const votes = listVotes(s.db, p.id);
    assert.deepEqual(votes.map((v) => [v.voter, v.value, v.reason]), [["owner", -1, "Тур дорогой"], ["Айгерим", 1, null]]);
    assert.match(String(s.lastEdit().text), /Голоса: 👍 1 · 👎 1$/);
  } finally {
    await s.cleanup();
  }
});

test("вывод «Принять»: тестировщик не автор — нет прав; владелец выбирает «задачи» → accepted, решение, итог", async () => {
  const s = await setup();
  try {
    const t = s.discussion("owner", "conclusion");
    await s.emitTopic(t);
    const card = s.lastCard();
    assert.match(card.text, /вывод готов/);
    assert.deepEqual(card.data, [`ca:${t.id}`, `cr:${t.id}`]);
    assert.equal(await s.press(TESTER, card, `ca:${t.id}`), NO_RIGHTS);

    assert.equal(await s.press(OWNER, card, `ca:${t.id}`), "Что дальше?");
    const menu = s.tg.of("editMessageReplyMarkup").at(-1)!.body;
    assert.deepEqual((keyboardOf(menu) as { callback_data: string }[][]).flat().map((b) => b.callback_data), [`cn:${t.id}:t`, `cn:${t.id}:o`, `cn:${t.id}:n`, `cx:${t.id}`]);
    assert.equal(getTopic(s.db, t.id)!.status, "conclusion");

    assert.equal(await s.press(OWNER, card, `cn:${t.id}:t`), "Принято: решение №1.");
    const after = getTopic(s.db, t.id)!;
    assert.equal(after.status, "accepted");
    assert.equal(after.decision_num, 1);
    assert.equal(s.plans.length, 1);
    assert.match(String(s.lastEdit().text), /✅ Принято — Владелец, 12:00: задачи через техлида, решение №1$/);
    assert.deepEqual(keyboardOf(s.lastEdit()), []);
    assert.equal(await s.press(OWNER, card, `cn:${t.id}:n`), STALE);
    assert.equal(s.plans.length, 1);
  } finally {
    await s.cleanup();
  }
});

test("вывод «Доработать»: автор темы отвечает комментарием → ideas, комментарий в теме", async () => {
  const s = await setup();
  try {
    const t = s.discussion("Айгерим", "conclusion");
    await s.emitTopic(t);
    const card = s.lastCard();
    assert.match(await s.press(TESTER, card, `cr:${t.id}`), /что доработать/);
    const ask = s.asks().at(-1)!;
    await s.say(TESTER, "Добавить сроки", { is_topic_message: true, message_thread_id: card.thread, reply_to_message: { message_id: ask.id } });
    assert.equal(getTopic(s.db, t.id)!.status, "ideas");
    assert.ok(texts(s, t).includes("Добавить сроки"));
    assert.match(String(s.lastEdit().text), /✏️ На доработку — Айгерим, 12:00: Добавить сроки$/);
  } finally {
    await s.cleanup();
  }
});
