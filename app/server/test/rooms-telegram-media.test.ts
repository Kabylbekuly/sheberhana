import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, MessageAttachmentsSchema } from "@sheberhana/shared";
import type { MessageAttachment } from "@sheberhana/shared";
import { messageView, topicView } from "../src/api/rooms.ts";
import { watchCaseTaskFiles } from "../src/api/rooms-files.ts";
import { listAttachments } from "../src/core/attachments.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMessage, createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { acceptRoomInvite, createRoomInvite, findRoomInvite, linkRoomTelegram } from "../src/db/rooms-telegram.ts";
import { createTelegramChannel } from "../src/notify/telegram.ts";
import type { TgUpdate } from "../src/notify/telegram.ts";
import type { VoiceResult } from "../src/notify/voice.ts";
import { roomFilePath } from "../src/rooms/attachments.ts";
import { caseTask, takeCase } from "../src/rooms/case.ts";
import { topicTelegram } from "../src/rooms/telegram-bridge-db.ts";
import { createTelegramBridge } from "../src/rooms/telegram-bridge.ts";
import { FILE_BAD_TYPE, VOICE_MARK, VOICE_NO_TEXT, createTelegramMedia, pickMedia } from "../src/rooms/telegram-media.ts";
import { createTelegramOutbox } from "../src/rooms/telegram-outbox.ts";
import { createRoomTelegramRouter } from "../src/rooms/telegram-router.ts";

// SPR-45-SERVER-TG_ROOM_MEDIA: скриншоты, файлы и голосовые из группы Telegram в чат проекта и обратно.
// Bot API поддельный (getFile и скачивание файлов — из памяти); настоящий Telegram не вызывается, расшифровка подменена.

const BOT_TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijk";
const GROUP = -1001234567;
const TESTER = 501;
const T = "2026-12-01 12:00:00";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(64, 1)]);
const EXE = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]), Buffer.alloc(64, 0)]);

interface Call {
  method: string;
  body: Record<string, unknown>;
}

function fakeBotApi() {
  const calls: Call[] = [];
  const downloads: string[] = [];
  /** file_id → путь и содержимое файла. */
  const files = new Map<string, { path: string; data: Buffer; size?: number }>();
  let nextMessage = 1000;
  let nextThread = 50;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (url.includes("/file/bot")) {
      const fp = url.split(`/file/bot${BOT_TOKEN}/`)[1]!;
      downloads.push(fp);
      const f = [...files.values()].find((x) => x.path === fp);
      return f ? new Response(new Uint8Array(f.data), { status: 200 }) : new Response("nope", { status: 404 });
    }
    const method = url.split("/").pop()!;
    let body: Record<string, unknown>;
    if (init?.body instanceof FormData) {
      body = {};
      for (const [k, v] of init.body.entries()) body[k] = v;
    } else body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });
    switch (method) {
      case "getMe":
        return ok({ id: 777, is_bot: true, username: "sheberhana_test_bot" });
      case "sendMessage":
      case "sendPhoto":
      case "sendDocument":
        return ok({ message_id: nextMessage++, chat: { id: body.chat_id } });
      case "createForumTopic":
        return ok({ message_thread_id: nextThread++, name: body.name });
      case "getFile": {
        const f = files.get(String(body.file_id));
        return f
          ? ok({ file_id: body.file_id, file_path: f.path, file_size: f.size ?? f.data.length })
          : new Response(JSON.stringify({ ok: false, description: "Bad Request: file not found" }), { status: 400 });
      }
      case "getUpdates":
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      default:
        return ok(true);
    }
  }) as typeof fetch;
  return { fetchFn, calls, downloads, files, of: (m: string) => calls.filter((c) => c.method === m) };
}

async function setup(opts: { transcribe?: (audio: Buffer) => VoiceResult } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-tg-media-"));
  const filesDir = path.join(dir, "files");
  const tg = fakeBotApi();
  const logs: string[] = [];
  const channel = createTelegramChannel({ db, board, tokenFile: path.join(dir, "telegram-token"), fetch: tg.fetchFn, retryMs: 5, log: (m) => logs.push(m) });
  await channel.setToken(BOT_TOKEN);
  await channel.stop();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "Кэлисти", path: "/tmp/kelisti" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "Кэлисти", "2026-12-01 10:00:00");
  linkRoomTelegram(db, { room_id: room.id, chat_id: GROUP, title: "Тестировщики", is_forum: true, time: "2026-12-01 10:00:00" });
  createRoomInvite(db, { room_id: room.id, code: "inv1", name: "Айгерим", role: "tester", expires: "2026-12-02 10:00:00", time: "2026-12-01 10:00:00" });
  acceptRoomInvite(db, findRoomInvite(db, "inv1", "2026-12-01 10:00:00")!, { user_id: TESTER, username: "aigerim", display_name: "Айгерим" }, "2026-12-01 10:00:00");

  let clock = Date.parse("2026-12-01T12:00:00Z");
  const outbox = createTelegramOutbox({ api: channel, now: () => clock, sleep: async (ms) => void (clock += ms), log: (m) => logs.push(m) });
  const transcribed: Buffer[] = [];
  const media = createTelegramMedia({
    api: channel,
    filesDir,
    log: (m) => logs.push(m),
    transcribe: async (input) => {
      transcribed.push(input.audio);
      return opts.transcribe ? opts.transcribe(input.audio) : { ok: false, reason: "not_configured", message: "не настроено" };
    },
  });
  const bridge = createTelegramBridge({ db, bus, api: channel, outbox, media, now: () => new Date("2026-12-01T12:00:00"), log: (m) => logs.push(m) });
  channel.setRoomHook(createRoomTelegramRouter({ db, api: channel, log: (m) => logs.push(m), onMessage: bridge.onMessage, onEdited: bridge.onEdited }));

  let updateId = 1;
  let messageId = 1;
  const chat = { id: GROUP, type: "supergroup", title: "Тестировщики", is_forum: true };
  const send = async (extra: Record<string, unknown>): Promise<TgUpdate> => {
    const u = { update_id: updateId++, message: { message_id: messageId++, chat, from: { id: TESTER, first_name: "Айгерим" }, ...extra } } as TgUpdate;
    await channel.handleUpdate(u);
    await outbox.idle();
    return u;
  };
  const rows = () =>
    (db.prepare("SELECT * FROM room_messages WHERE source = 'telegram' ORDER BY id").all() as Record<string, unknown>[]).map((r) => ({
      ...r,
      text: String(r.text),
      topic_id: r.topic_id === null ? null : Number(r.topic_id),
      attachments: MessageAttachmentsSchema.parse(JSON.parse(String(r.attachments))),
    }));
  const cleanup = async () => {
    bridge.dispose();
    await channel.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { db, bus, board, channel, tg, logs, pid, room, filesDir, send, rows, transcribed, flush: () => outbox.idle(), cleanup };
}

const filesIn = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

test("фото с подписью → сообщение с вложением-картинкой в общем чате; повтор того же file_unique_id не пишет второй файл", async () => {
  const ctx = await setup();
  try {
    ctx.tg.files.set("small", { path: "photos/file_1.jpg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]) });
    ctx.tg.files.set("big", { path: "photos/file_2.jpg", data: PNG });
    const photo = [
      { file_id: "small", file_unique_id: "AQADsmall", width: 90, height: 60, file_size: 6 },
      { file_id: "big", file_unique_id: "AQADbig1", width: 1280, height: 800, file_size: PNG.length },
    ];
    await ctx.send({ photo, caption: "Кнопка «Войти» серая" });
    const rows = ctx.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.text, "Кнопка «Войти» серая");
    assert.equal(rows[0]!.topic_id, null);
    const a = rows[0]!.attachments[0]!;
    // самый большой размер; тип — по содержимому (PNG), хотя Telegram назвал файл .jpg
    assert.equal(a.name, "tg-AQADbig1.png");
    assert.equal(a.mime, "image/png");
    assert.equal(a.size, PNG.length);
    assert.equal(a.url, `/api/projects/${ctx.pid}/room/files/general/tg-AQADbig1.png`);
    assert.deepEqual(ctx.tg.downloads, ["photos/file_2.jpg"]);
    const dir = path.join(ctx.filesDir, "rooms", String(ctx.room.id), "general");
    assert.deepEqual(filesIn(dir), ["tg-AQADbig1.png"]);
    assert.deepEqual(fs.readFileSync(path.join(dir, "tg-AQADbig1.png")), PNG);
    // из Telegram обратно в группу ничего не уходит
    assert.equal(ctx.tg.of("sendPhoto").length + ctx.tg.of("sendMessage").length, 0);

    // то же фото пересланное ещё раз (новое сообщение, тот же file_unique_id) — файл один
    const mtime = fs.statSync(path.join(dir, "tg-AQADbig1.png")).mtimeMs;
    await ctx.send({ photo, caption: "Ещё раз" });
    assert.equal(ctx.rows().length, 2);
    assert.equal(ctx.rows()[1]!.attachments[0]!.url, a.url);
    assert.deepEqual(filesIn(dir), ["tg-AQADbig1.png"]);
    assert.equal(fs.statSync(path.join(dir, "tg-AQADbig1.png")).mtimeMs, mtime);

    // повторная доставка того же обновления — ни второго сообщения, ни второго скачивания
    const u = await ctx.send({ photo, caption: "Третий" });
    const before = ctx.tg.downloads.length;
    await ctx.channel.handleUpdate(u);
    await ctx.flush();
    assert.equal(ctx.rows().length, 3);
    assert.equal(ctx.tg.downloads.length, before);
  } finally {
    await ctx.cleanup();
  }
});

test("файл больше 20 МБ: в группу — «слишком большой», в чат — текст без вложения, файл не скачивается", async () => {
  const ctx = await setup();
  try {
    ctx.tg.files.set("huge", { path: "documents/big.log", data: Buffer.from("x"), size: 25 * 1024 * 1024 });
    await ctx.send({ document: { file_id: "huge", file_unique_id: "AgADhuge", file_name: "app.log", file_size: 25 * 1024 * 1024 }, caption: "Лог падения" });
    const rows = ctx.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.text, "Лог падения");
    assert.deepEqual(rows[0]!.attachments, []);
    assert.deepEqual(ctx.tg.downloads, []);
    assert.equal(ctx.tg.of("getFile").length, 0);
    const sent = ctx.tg.of("sendMessage");
    assert.equal(sent.length, 1);
    assert.match(String(sent[0]!.body.text), /слишком большой/);

    // размер узнаётся только из getFile — тоже отказ
    ctx.tg.files.set("huge2", { path: "documents/big2.log", data: Buffer.from("x"), size: 21 * 1024 * 1024 });
    await ctx.send({ document: { file_id: "huge2", file_unique_id: "AgADhuge2" } });
    assert.deepEqual(ctx.rows()[1]!.attachments, []);
    assert.equal(ctx.rows()[1]!.text, "📎 Файл");
    assert.deepEqual(ctx.tg.downloads, []);
  } finally {
    await ctx.cleanup();
  }
});

test("документ: имя из Telegram только для показа, на диске — своё; .exe не берётся", async () => {
  const ctx = await setup();
  try {
    ctx.tg.files.set("log", { path: "documents/file_9.txt", data: Buffer.from("ERROR at line 1\nстек вызовов\n") });
    await ctx.send({ document: { file_id: "log", file_unique_id: "../../x", file_name: "../../etc/passwd.log" } });
    const a = ctx.rows()[0]!.attachments[0]!;
    assert.equal(a.name, "passwd.log");
    assert.equal(a.mime, "text/plain");
    assert.match(a.url!, /\/room\/files\/general\/tg-[0-9a-f]{32}\.txt$/);
    const roomDir = path.join(ctx.filesDir, "rooms", String(ctx.room.id));
    assert.equal(filesIn(path.join(roomDir, "general")).length, 1);
    assert.ok(!fs.existsSync(path.join(ctx.filesDir, "x")));

    ctx.tg.files.set("exe", { path: "documents/file_10.exe", data: EXE });
    await ctx.send({ document: { file_id: "exe", file_unique_id: "AgADexe", file_name: "fix.png" }, caption: "Попробуйте это" });
    const r = ctx.rows()[1]!;
    assert.equal(r.text, "Попробуйте это");
    assert.deepEqual(r.attachments, []);
    assert.equal(filesIn(path.join(roomDir, "general")).length, 1);
    assert.equal(ctx.tg.of("sendMessage").at(-1)!.body.text, FILE_BAD_TYPE);
  } finally {
    await ctx.cleanup();
  }
});

test("голосовое → текст «… (голосом)» и аудио-вложение; без расшифровки — пометка", async () => {
  const ctx = await setup({ transcribe: (audio) => (audio.length > 70 ? { ok: true, text: "Не открывается корзина" } : { ok: false, reason: "not_configured", message: "нет whisper" }) });
  try {
    ctx.tg.files.set("v1", { path: "voice/file_3.oga", data: Buffer.concat([OGG, Buffer.alloc(10)]) });
    await ctx.send({ voice: { file_id: "v1", file_unique_id: "AwADv1", duration: 4, mime_type: "audio/ogg" } });
    const r = ctx.rows()[0]!;
    assert.equal(r.text, `Не открывается корзина ${VOICE_MARK}`);
    assert.equal(r.attachments[0]!.mime, "audio/ogg");
    assert.equal(r.attachments[0]!.name, "tg-AwADv1.ogg");
    assert.equal(ctx.transcribed.length, 1);

    ctx.tg.files.set("v2", { path: "voice/file_4.oga", data: OGG });
    await ctx.send({ voice: { file_id: "v2", file_unique_id: "AwADv2", duration: 2 } });
    const r2 = ctx.rows()[1]!;
    assert.equal(r2.text, VOICE_NO_TEXT);
    assert.equal(r2.attachments.length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("фото в теме форума → папка темы; задача из обращения получает скриншоты; файл с сайта уходит в группу sendPhoto", async () => {
  const ctx = await setup();
  let copied!: (names: string[]) => void;
  const copiedP = new Promise<string[]>((resolve) => (copied = resolve));
  const off = watchCaseTaskFiles({ db: ctx.db, bus: ctx.bus, filesDir: ctx.filesDir, onCopied: (_id, names) => copied(names) });
  try {
    const t = createTopic(ctx.db, { room_id: ctx.room.id, kind: "case", title: "Корзина пустая", author: "owner", time: T });
    ctx.bus.emit({ type: "room.topic", project_id: ctx.pid, room_id: ctx.room.id, topic: topicView(t) });
    await ctx.flush();
    const thread = topicTelegram(ctx.db, t.id)!.thread;
    ctx.tg.files.set("shot", { path: "photos/file_5.jpg", data: PNG });
    await ctx.send({ photo: [{ file_id: "shot", file_unique_id: "AQADshot", width: 800, height: 600 }], is_topic_message: true, message_thread_id: thread });
    const r = ctx.rows()[0]!;
    assert.equal(r.topic_id, t.id);
    assert.equal(r.text, "📷 Скриншот");
    assert.equal(r.attachments[0]!.url, `/api/projects/${ctx.pid}/room/files/${t.num}/tg-AQADshot.png`);
    assert.ok(roomFilePath(ctx.filesDir, ctx.room.id, String(t.num), "tg-AQADshot.png"));

    // обращение → задача: скриншот темы во вложениях задачи
    takeCase(ctx.db, t.id, "owner", T);
    const { task } = caseTask({ db: ctx.db, board: ctx.board }, t.id, "owner", { title: "Починить корзину" }, T);
    assert.deepEqual(await copiedP, ["чат-tg-AQADshot.png"]);
    const list = await listAttachments(ctx.filesDir, ctx.pid, task.id);
    assert.deepEqual(list.map((a) => a.name), ["чат-tg-AQADshot.png"]);
    assert.equal(list[0]!.size, PNG.length);

    // владелец на сайте отвечает с тем же файлом → sendPhoto в ту же тему форума, файл — multipart
    const att: MessageAttachment[] = [{ name: "экран.png", url: r.attachments[0]!.url!, mime: "image/png", size: PNG.length }];
    const m = addMessage(ctx.db, "owner", { room_id: ctx.room.id, topic_id: t.id, text: "Вот так у меня", attachments: att, time: T });
    ctx.bus.emit({ type: "room.message", project_id: ctx.pid, room_id: ctx.room.id, topic_num: t.num, message: messageView(m) });
    await ctx.flush();
    const photos = ctx.tg.of("sendPhoto");
    assert.equal(photos.length, 1);
    assert.equal(photos[0]!.body.message_thread_id, String(thread));
    assert.equal(photos[0]!.body.chat_id, String(GROUP));
    const f = photos[0]!.body.photo as File;
    assert.ok(f instanceof Blob);
    assert.equal(f.name, "экран.png");
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), PNG);

    // чужая ссылка (другой проект, внешний адрес) в группу файлом не уходит
    const m2 = addMessage(ctx.db, "owner", {
      room_id: ctx.room.id,
      topic_id: t.id,
      text: "чужое",
      attachments: [{ name: "a.png", url: `/api/projects/${ctx.pid + 1}/room/files/${t.num}/tg-AQADshot.png` }, { name: "b", url: "https://example.com/b.png" }],
      time: T,
    });
    ctx.bus.emit({ type: "room.message", project_id: ctx.pid, room_id: ctx.room.id, topic_num: t.num, message: messageView(m2) });
    await ctx.flush();
    assert.equal(ctx.tg.of("sendPhoto").length + ctx.tg.of("sendDocument").length, 1);
  } finally {
    off();
    await ctx.cleanup();
  }
});

test("/баг с подписью к скриншоту: тема открыта, скриншот — вложение первого сообщения темы", async () => {
  const ctx = await setup();
  try {
    ctx.tg.files.set("s", { path: "photos/file_7.jpg", data: PNG });
    await ctx.send({ photo: [{ file_id: "s", file_unique_id: "AQADcmd" }], caption: "/баг Не грузится профиль" });
    const r = ctx.rows()[0]!;
    assert.notEqual(r.topic_id, null);
    const num = Number((ctx.db.prepare("SELECT num FROM topics WHERE id = ?").get(Number(r.topic_id)) as { num: number }).num);
    assert.equal(r.attachments.length, 1);
    assert.equal(r.attachments[0]!.url, `/api/projects/${ctx.pid}/room/files/${num}/tg-AQADcmd.png`);
  } finally {
    await ctx.cleanup();
  }
});

test("pickMedia: фото — самый большой размер; без файлов — null", () => {
  assert.equal(pickMedia({ message_id: 1, text: "привет" }), null);
  const p = pickMedia({ message_id: 1, photo: [{ file_id: "a", file_size: 10 }, { file_id: "b", file_size: 30 }, { file_id: "c", file_size: 20 }] } as never);
  assert.equal(p?.file.file_id, "b");
});
