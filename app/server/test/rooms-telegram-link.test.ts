import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RoomTelegramStatusSchema } from "@sheberhana/shared";
import { ensureProjectRoom } from "../src/db/rooms.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import {
  getRoomTelegram,
  listRoomTelegramMembers,
  roomTelegramByChat,
} from "../src/db/rooms-telegram.ts";
import { createTelegramChannel } from "../src/notify/telegram.ts";
import type { TgUpdate } from "../src/notify/telegram.ts";
import { JOIN_BAD_CODE, LINK_BAD_CODE, STRANGER_REPLY, issueInvite, issueLinkCode, roomTelegramStatus } from "../src/rooms/telegram-link.ts";
import { BOT_ID, BOT_TOKEN, GROUP, GROUP2, OWNER_CHAT, OWNER_USER, group, setupRooms } from "./rooms-telegram-link-fake.ts";

// SPR-45-SERVER-TG_ROOM_LINK: маршрутизация обновлений Telegram в чат проекта, связь группы кодом /link,
// приглашения /join, незнакомцы раз в сутки. Только поддельный Bot API.

const NOW = new Date("2026-12-01T12:00:00");
const roomOf = (ctx: ReturnType<typeof setupRooms>, pid = ctx.pid) => ensureProjectRoom(ctx.db, pid, "r", "2026-12-01 10:00:00");
const lastText = (ctx: ReturnType<typeof setupRooms>) => String(ctx.tg.sent().at(-1)?.body.text ?? "");

test("маршрутизация: чат владельца — как раньше, другая группа и личка — в onRoomUpdate", async () => {
  const ctx = setupRooms();
  try {
    await ctx.pairOwner();
    const seen: TgUpdate[] = [];
    ctx.channel.setRoomHook({ onRoomUpdate: async (u) => void seen.push(u) });

    // чат владельца: /status отвечает как раньше, в хук не уходит
    await ctx.say({ id: OWNER_CHAT, type: "private" }, OWNER_USER, "/status");
    assert.equal(seen.length, 0);
    assert.equal(ctx.tg.sent().at(-1)?.body.chat_id, OWNER_CHAT);

    // группа и личка постороннего — в хук; нажатие кнопки в группе — тоже
    await ctx.say(group(), 1, "привет");
    await ctx.say({ id: 555, type: "private" }, 555, "/join abc");
    await ctx.channel.handleUpdate({ update_id: 99, callback_query: { id: "q", data: "x", message: { message_id: 5, chat: group() } } });
    assert.equal(seen.length, 3);
    assert.ok(seen[2]!.callback_query);

    // /start привязки уведомлений из чужого чата — не в хук (старое поведение: молча)
    const before = ctx.tg.sent().length;
    await ctx.say({ id: 555, type: "private" }, 555, "/start неверный");
    assert.equal(seen.length, 3);
    assert.equal(ctx.tg.sent().length, before);

    // без хука чужие чаты по-прежнему молча игнорируются
    ctx.channel.setRoomHook(null);
    await ctx.say(group(), 1, "привет");
    assert.equal(ctx.tg.sent().length, before);
  } finally {
    await ctx.cleanup();
  }
});

test("привязка уведомлений запоминает владельца в Telegram (кто прислал /start)", async () => {
  const ctx = setupRooms();
  try {
    await ctx.pairOwner();
    assert.deepEqual(ctx.channel.identity(), { bot_id: BOT_ID, bot: "sheberhana_test_bot", owner_user_id: OWNER_USER });
  } finally {
    await ctx.cleanup();
  }
});

test("связь группы: код → /link → связь, ответ с названием проекта; форум и название из getChat", async () => {
  const ctx = setupRooms();
  try {
    await ctx.pairOwner();
    ctx.tg.memberStatus.set(GROUP, "administrator");
    ctx.tg.chats.set(GROUP, { title: "QA Кэлисти", is_forum: true });
    const room = roomOf(ctx);
    const { code, command } = issueLinkCode(ctx.db, room, NOW, "sheberhana_test_bot");
    assert.equal(command, `/link ${code}`);

    await ctx.say(group(), 1, `/link@sheberhana_test_bot ${code}`);
    assert.equal(lastText(ctx), "Группа связана с чатом проекта Кэлисти.");
    const ch = roomTelegramByChat(ctx.db, GROUP)!;
    assert.equal(ch.room_id, room.id);
    assert.equal(ch.title, "QA Кэлисти");
    assert.equal(ch.is_forum, true);
    assert.equal(ch.link_code, null, "код одноразовый");
    const cm = ctx.tg.calls.find((c) => c.method === "getChatMember")!;
    assert.deepEqual(cm.body, { chat_id: GROUP, user_id: BOT_ID });

    // повтор того же кода в другой группе — отказ
    ctx.tg.memberStatus.set(GROUP2, "administrator");
    await ctx.say(group(GROUP2), 1, `/link ${code}`);
    assert.equal(lastText(ctx), LINK_BAD_CODE);
    assert.equal(roomTelegramByChat(ctx.db, GROUP2), undefined);

    const st = await roomTelegramStatus(ctx.db, room, ctx.channel, true, NOW);
    assert.equal(RoomTelegramStatusSchema.parse(st).linked, true);
    assert.equal(st.bot_admin, true);
    assert.equal(st.is_forum, true);
  } finally {
    await ctx.cleanup();
  }
});

test("связь группы: устаревший или чужой код — отказ; бот не админ — отказ с объяснением; вторая комната — отказ", async () => {
  let t = NOW.getTime();
  const ctx = setupRooms({ now: () => new Date(t) });
  try {
    await ctx.pairOwner();
    const room = roomOf(ctx);
    ctx.tg.chats.set(GROUP, { title: "QA" });

    await ctx.say(group(), 1, "/link deadbeef");
    assert.equal(lastText(ctx), LINK_BAD_CODE);

    // бот не администратор: объяснение, связи нет, код ещё действует
    const { code } = issueLinkCode(ctx.db, room, new Date(t), "sheberhana_test_bot");
    await ctx.say(group(), 1, `/link ${code}`);
    assert.match(lastText(ctx), /Бот не администратор группы/);
    assert.equal(roomTelegramByChat(ctx.db, GROUP), undefined);
    assert.equal(getRoomTelegram(ctx.db, room.id)!.link_code, code);

    // через 10 минут код устарел
    ctx.tg.memberStatus.set(GROUP, "administrator");
    t += 10 * 60 * 1000 + 1000;
    await ctx.say(group(), 1, `/link ${code}`);
    assert.equal(lastText(ctx), LINK_BAD_CODE);

    // свежий код — связь
    const fresh = issueLinkCode(ctx.db, room, new Date(t), null);
    await ctx.say(group(), 1, `/link ${fresh.code}`);
    assert.match(lastText(ctx), /^Группа связана/);

    // та же группа к другому проекту — отказ с текстом, связь не меняется
    const other = roomOf(ctx, ctx.otherPid);
    const code2 = issueLinkCode(ctx.db, other, new Date(t), null).code;
    await ctx.say(group(), 1, `/link ${code2}`);
    assert.equal(lastText(ctx), "Эта группа уже связана с чатом проекта Кэлисти. Сначала отвяжите её там.");
    assert.equal(roomTelegramByChat(ctx.db, GROUP)!.room_id, room.id);

    // /link в личке не работает (там только /join)
    const before = ctx.tg.sent().length;
    await ctx.say({ id: 31, type: "private" }, 31, `/link ${code2}`);
    assert.equal(ctx.tg.sent().length, before);
  } finally {
    await ctx.cleanup();
  }
});

test("приглашение: /join привязывает человека к роли; повтор кода — отказ; в личку тоже работает", async () => {
  const ctx = setupRooms();
  try {
    await ctx.pairOwner();
    const room = roomOf(ctx);
    const inv = issueInvite(ctx.db, room, { name: "Айгерим", role: "tester" }, NOW, "sheberhana_test_bot");
    assert.equal(inv.command, `/join ${inv.code}`);

    await ctx.say(group(), 21, `/join ${inv.code}`);
    assert.equal(lastText(ctx), "Айгерим, вы в чате проекта Кэлисти как тестировщик.");
    const members = listRoomTelegramMembers(ctx.db, room.id);
    assert.equal(members.length, 1);
    assert.deepEqual(
      { ...members[0], member_id: 0 },
      { member_id: 0, name: "Айгерим", role: "tester", telegram_user_id: 21, telegram_username: "u21", display_name: "Айгерим" },
    );

    // повтор тем же кодом (другим человеком) — отказ
    await ctx.say(group(), 22, `/join ${inv.code}`);
    assert.equal(lastText(ctx), JOIN_BAD_CODE);
    assert.equal(listRoomTelegramMembers(ctx.db, room.id).length, 1);

    // в личку бота: второе приглашение, роль разработчика
    const inv2 = issueInvite(ctx.db, room, { name: "Ержан", role: "dev" }, NOW, null);
    await ctx.say({ id: 23, type: "private" }, 23, `/join ${inv2.code}`);
    assert.equal(lastText(ctx), "Ержан, вы в чате проекта Кэлисти как разработчик.");

    // тот же человек по новому приглашению — отказ, код не сгорает
    const inv3 = issueInvite(ctx.db, room, { name: "Ержан2", role: "analyst" }, NOW, null);
    await ctx.say({ id: 23, type: "private" }, 23, `/join ${inv3.code}`);
    assert.match(lastText(ctx), /уже в чате проекта/);
    await ctx.say({ id: 24, type: "private" }, 24, `/join ${inv3.code}`);
    assert.match(lastText(ctx), /Ержан2, вы в чате проекта Кэлисти как аналитик/);

    // в личке всё, кроме /join, молча игнорируется
    const before = ctx.tg.sent().length;
    await ctx.say({ id: 25, type: "private" }, 25, "привет");
    assert.equal(ctx.tg.sent().length, before);
  } finally {
    await ctx.cleanup();
  }
});

test("приглашение устаревает через 24 часа", async () => {
  let t = NOW.getTime();
  const ctx = setupRooms({ now: () => new Date(t) });
  try {
    await ctx.pairOwner();
    const inv = issueInvite(ctx.db, roomOf(ctx), { name: "Айгерим", role: "tester" }, new Date(t), null);
    t += 24 * 60 * 60 * 1000 + 1000;
    await ctx.say({ id: 21, type: "private" }, 21, `/join ${inv.code}`);
    assert.equal(lastText(ctx), JOIN_BAD_CODE);
  } finally {
    await ctx.cleanup();
  }
});

test("незнакомец в связанной группе: ответ не чаще раза в сутки; участник и владелец — в обработчик комнаты", async () => {
  let t = NOW.getTime();
  const ctx = setupRooms({ now: () => new Date(t) });
  try {
    await ctx.pairOwner();
    const room = roomOf(ctx);
    ctx.tg.memberStatus.set(GROUP, "creator");
    await ctx.say(group(), 1, `/link ${issueLinkCode(ctx.db, room, new Date(t), null).code}`);
    const inv = issueInvite(ctx.db, room, { name: "Айгерим", role: "tester" }, new Date(t), null);
    await ctx.say(group(), 21, `/join ${inv.code}`);
    ctx.tg.calls.length = 0;
    ctx.logs.length = 0;

    await ctx.say(group(), 66, "у меня не работает вход");
    assert.equal(ctx.tg.sent().length, 1);
    assert.equal(lastText(ctx), STRANGER_REPLY);
    await ctx.say(group(), 66, "алло?");
    t += 23 * 60 * 60 * 1000;
    await ctx.say(group(), 66, "ещё раз");
    assert.equal(ctx.tg.sent().length, 1, "в те же сутки — молча");
    t += 60 * 60 * 1000;
    await ctx.say(group(), 66, "прошли сутки");
    assert.equal(ctx.tg.sent().length, 2);
    // другой незнакомец — свой счёт
    await ctx.say(group(), 67, "я тоже");
    assert.equal(ctx.tg.sent().length, 3);
    // сообщения незнакомцев в обработчик не попадают
    assert.ok(!ctx.logs.some((l) => l.includes("сообщение получено")));

    // участник и владелец — заглушка обработчика комнаты, без ответа в группу
    await ctx.say(group(), 21, "проверила, работает");
    await ctx.say(group(), OWNER_USER, "спасибо");
    assert.equal(ctx.tg.sent().length, 3);
    assert.equal(ctx.logs.filter((l) => l.includes("сообщение получено")).length, 2);

    // несвязанная группа — тишина
    await ctx.say(group(GROUP2), 66, "есть кто?");
    assert.equal(ctx.tg.sent().length, 3);
  } finally {
    await ctx.cleanup();
  }
});

test("токен бота не попадает в журнал и состояние: ошибка getChatMember с токеном в тексте", async () => {
  const ctx = setupRooms();
  try {
    await ctx.pairOwner();
    const room = roomOf(ctx);
    ctx.tg.failChatMember(`Bad Request: bot${BOT_TOKEN} is not a member`);
    const { code } = issueLinkCode(ctx.db, room, NOW, null);
    await ctx.say(group(), 1, `/link ${code}`);
    assert.match(lastText(ctx), /Не удалось проверить права бота/);
    assert.ok(!lastText(ctx).includes(BOT_TOKEN));
    for (const c of ctx.tg.sent()) assert.ok(!JSON.stringify(c.body).includes(BOT_TOKEN));
    assert.ok(!ctx.logs.join("\n").includes(BOT_TOKEN));

    // состояние для сайта: ошибка без токена
    ctx.tg.failChatMember(null);
    ctx.tg.memberStatus.set(GROUP, "administrator");
    await ctx.say(group(), 1, `/link ${code}`);
    ctx.tg.failChatMember(`Forbidden: ${BOT_TOKEN}`);
    const st = await roomTelegramStatus(ctx.db, room, ctx.channel, true, NOW);
    assert.equal(st.bot_admin, null);
    assert.ok(st.error && !st.error.includes(BOT_TOKEN));
    assert.ok(!JSON.stringify(st).includes(BOT_TOKEN));
  } finally {
    await ctx.cleanup();
  }
});

test("опрос нужен и без чата владельца, если есть связанная группа или действующий код", async () => {
  const ctx = setupRooms();
  try {
    await ctx.channel.setToken(BOT_TOKEN);
    assert.equal(ctx.channel.polling(), false);
    issueLinkCode(ctx.db, roomOf(ctx), NOW, null);
    assert.equal(ctx.router.wantsPolling?.(), true);
    ctx.channel.start();
    assert.equal(ctx.channel.polling(), true);
  } finally {
    await ctx.cleanup();
  }
});

test("миграция tg_room_link: старые участники читаются, telegram_user_id уникален в комнате, канал — одна группа на комнату", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-tg-room-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "q.db");
  const old = new DatabaseSync(file);
  migrate(old, MIGRATIONS);
  old.close();
  const db = openDb(file, { backupDir: path.join(dir, "backups") });
  t.after(() => db.close());
  const pid = Number(
    db.prepare("INSERT INTO projects (name, path, created) VALUES ('p', '/p', '2026-12-01 10:00')").run().lastInsertRowid,
  );
  const room = ensureProjectRoom(db, pid, "p", "2026-12-01 10:00:00");
  db.prepare("INSERT INTO room_members (room_id, kind, name, role) VALUES (?, 'human', 'Аня', 'tester')").run(room.id);
  const cols = db.prepare("PRAGMA table_info(room_members)").all().map((r) => String(r.name));
  for (const c of ["telegram_user_id", "telegram_username", "display_name"]) assert.ok(cols.includes(c), c);
  assert.equal(db.prepare("SELECT telegram_user_id FROM room_members").get()!.telegram_user_id, null);
  db.prepare("UPDATE room_members SET telegram_user_id = 5").run();
  assert.throws(
    () => db.prepare("INSERT INTO room_members (room_id, kind, name, role, telegram_user_id) VALUES (?, 'human', 'Б', 'dev', 5)").run(room.id),
    /UNIQUE constraint failed/,
  );
  db.prepare("INSERT INTO room_channels (room_id, kind, chat_id, title, linked_at) VALUES (?, 'telegram', -1, 'g', '2026-12-01 10:00:00')").run(room.id);
  assert.throws(
    () => db.prepare("INSERT INTO room_channels (room_id, kind, chat_id, linked_at) VALUES (?, 'telegram', -2, '2026-12-01 10:00:00')").run(room.id),
    /UNIQUE constraint failed/,
  );
  assert.throws(() => db.prepare("INSERT INTO room_channels (room_id, kind) VALUES (?, 'slack')").run(room.id), /CHECK constraint failed/);
});

// createTelegramChannel без хука и с хуком через deps.rooms — одно и то же
test("хук через deps.rooms", async () => {
  const db = openDb(":memory:");
  const seen: TgUpdate[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-tg-hook-"));
  const tokenFile = path.join(dir, "t");
  fs.writeFileSync(tokenFile, BOT_TOKEN);
  const { createBoard } = await import("../src/core/board.ts");
  const { EventBus } = await import("../src/core/bus.ts");
  const ch = createTelegramChannel({
    db,
    board: createBoard({ db, bus: new EventBus() }),
    tokenFile,
    fetch: (async () => new Response(JSON.stringify({ ok: true, result: true }))) as typeof fetch,
    rooms: { onRoomUpdate: async (u) => void seen.push(u) },
  });
  await ch.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: GROUP }, text: "hi" } });
  assert.equal(seen.length, 1);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
