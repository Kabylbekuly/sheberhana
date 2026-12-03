import type { JevAnswer, JevClient } from "../src/routing/jev.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { MergeResult, Notification, TaskStatus } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { setNotificationSettings } from "../src/db/notifications.ts";
import { insertProject } from "../src/db/projects.ts";
import { listTaskRatings } from "../src/db/ratings.ts";
import { getSetting } from "../src/db/settings.ts";
import { getTask, getTaskDetail, insertTask } from "../src/db/tasks.ts";
import { createNotifier } from "../src/notify/notifier.ts";
import { ANSWER_HINT, OPTIONS_HINT, TG_HOLD_REASON, createTelegramChannel, scrubToken } from "../src/notify/telegram.ts";
import { VOICE_NOT_CONFIGURED, VOICE_TOO_LONG } from "../src/notify/voice.ts";
import type { VoiceOptions } from "../src/notify/voice.ts";

const BOT_TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijk";
const CHAT = 4242;
const STRANGER = 9999;

interface Call {
  method: string;
  body: Record<string, unknown>;
  url: string;
}

/** Поддельный Bot API: запоминает вызовы, отвечает по методу; getUpdates — из очереди, иначе ждёт отмены. */
function fakeTelegram() {
  const calls: Call[] = [];
  const updates: unknown[][] = [];
  const files = new Map<string, { file_path: string; data: Uint8Array }>();
  let nextMessageId = 100;
  let failSend: string | null = null;
  let throwSend: Error | null = null;
  let throwDownload: Error | null = null;

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const fileMatch = /\/file\/bot[^/]+\/(.+)$/.exec(url);
    if (fileMatch) {
      calls.push({ method: "download", body: { file_path: fileMatch[1] }, url });
      if (throwDownload) throw throwDownload;
      const entry = [...files.values()].find((f) => f.file_path === fileMatch[1]);
      if (!entry) return new Response("not found", { status: 404 });
      return new Response(Buffer.from(entry.data), { status: 200 });
    }
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body, url });
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    switch (method) {
      case "getMe":
        return ok({ id: 777, is_bot: true, username: "sheberhana_test_bot" });
      case "sendMessage":
        if (throwSend) throw throwSend;
        if (failSend) return new Response(JSON.stringify({ ok: false, error_code: 403, description: failSend }), { status: 403 });
        return ok({ message_id: nextMessageId++, chat: { id: body.chat_id }, text: body.text });
      case "getFile": {
        const fid = String(body.file_id ?? "");
        const entry = files.get(fid);
        if (!entry) return new Response(JSON.stringify({ ok: false, description: "file not found" }), { status: 400 });
        return ok({ file_id: fid, file_path: entry.file_path, file_size: entry.data.byteLength });
      }
      case "answerCallbackQuery":
        return ok(true);
      case "editMessageText":
        return ok({ message_id: body.message_id, chat: { id: body.chat_id }, text: body.text });
      case "getUpdates": {
        const batch = updates.shift();
        if (batch) return ok(batch);
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }
      default:
        return new Response(JSON.stringify({ ok: false, description: "нет метода" }), { status: 404 });
    }
  }) as typeof fetch;

  return {
    fetchFn,
    calls,
    updates,
    files,
    sent: () => calls.filter((c) => c.method === "sendMessage"),
    failSend: (d: string | null) => {
      failSend = d;
    },
    throwSend: (e: Error | null) => {
      throwSend = e;
    },
    throwDownload: (e: Error | null) => {
      throwDownload = e;
    },
  };
}

function mk(opts: { status?: TaskStatus; now?: () => Date; merge?: boolean; voice?: VoiceOptions; jev?: JevClient } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-tg-"));
  const tokenFile = path.join(dir, "telegram-token");
  const tg = fakeTelegram();
  const logs: string[] = [];
  const project = insertProject(db, CreateProjectSchema.parse({ name: "Кэлисти", path: "/tmp/sheber-tg" }), "2026-11-28 00:00");
  const tid = "SPR-32-SERVER-Q";
  insertTask(
    db,
    {
      id: tid,
      project_id: project.id,
      title: "Задача с вопросом",
      sprint: 32,
      area: "SERVER",
      priority: "P1",
      status: opts.status ?? "hold",
      owner: "",
      hold_reason: "какую базу брать?",
      branch: `task/${tid}`,
      scope: ["a.ts"],
      depends_on: [],
      check: "",
      cost: 0,
      tokens: 0,
      returns: 0,
      created: "2026-11-28 09:00",
      updated: "2026-11-28 09:00",
    },
    "## Цель\nТест",
  );
  // поддельная очередь слияния: помечает задачу влитой, как mergeQueue.mergeOne при удаче
  const merges: string[] = [];
  const merge = async (pid: number, id: string): Promise<MergeResult> => {
    merges.push(id);
    board.markMerged(pid, id, "abc1234", "main");
    return { id, result: "merged", sha: "abc1234", message: "влита в main" };
  };
  const channel = createTelegramChannel({
    db,
    board,
    tokenFile,
    ...(opts.merge ? { merge } : {}),
    siteUrl: "http://127.0.0.1:4311/",
    fetch: tg.fetchFn,
    retryMs: 5,
    log: (m) => logs.push(m),
    listRunners: (pid) =>
      pid === project.id ? [{ project_id: pid, name: "dev-1", task_id: "SPR-32-SERVER-W", alive: true, idle: false }] : [],
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.voice ? { voice: opts.voice } : {}),
    ...(opts.jev ? { jev: opts.jev } : {}),
  });
  const cleanup = async () => {
    await channel.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { db, bus, board, channel, tg, logs, project, tid, tokenFile, dir, merges, cleanup };
}

async function paired(ctx: ReturnType<typeof mk>) {
  await ctx.channel.setToken(BOT_TOKEN);
  const { code } = ctx.channel.pair();
  await ctx.channel.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, text: `/start ${code}` } });
  await ctx.channel.stop();
  ctx.tg.calls.length = 0;
}

/** id сообщения-вопроса, запомненного каналом. */
function questionId(ctx: ReturnType<typeof mk>): number {
  const st = JSON.parse(getSetting(ctx.db, "telegram")!) as { questions: { message_id: number }[] };
  assert.equal(st.questions.length, 1);
  return st.questions[0]!.message_id;
}

const question = (project_id: number, task_id: string): Notification => ({
  id: 1,
  kind: "hold_question",
  project_id,
  task_id,
  title: `Вопрос агента: ${task_id}: Задача с вопросом`,
  text: "какую базу брать?",
  url: `/p/${project_id}/tasks/${task_id}`,
  time: "2026-11-28 10:00:00",
  read: false,
  channels: ["app", "telegram"],
});

const ON = { app: true, browser: false, telegram: true } as const;

test("токен: файл 0600, getMe даёт имя бота, токена нет в состоянии и настройках", async () => {
  const ctx = mk();
  try {
    const st = await ctx.channel.setToken(` ${BOT_TOKEN} `);
    assert.equal(st.configured, true);
    assert.equal(st.bot, "sheberhana_test_bot");
    assert.equal(st.paired, false);
    assert.equal(fs.statSync(ctx.tokenFile).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(ctx.tokenFile, "utf8").trim(), BOT_TOKEN);
    assert.ok(!JSON.stringify(st).includes(BOT_TOKEN));
    assert.ok(!(getSetting(ctx.db, "telegram") ?? "").includes(BOT_TOKEN));
    assert.equal(ctx.channel.polling(), false, "без чата и кода опрос не нужен");
  } finally {
    await ctx.cleanup();
  }
});

test("привязка: /start с кодом запоминает чат; чужой код и повтор кода не срабатывают", async () => {
  const ctx = mk();
  try {
    await ctx.channel.setToken(BOT_TOKEN);
    const pair = ctx.channel.pair();
    assert.equal(pair.link, `https://t.me/sheberhana_test_bot?start=${pair.code}`);
    assert.equal(ctx.channel.status().pairing, true);
    assert.equal(ctx.channel.polling(), true, "во время привязки опрос идёт");

    await ctx.channel.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: STRANGER }, text: "/start неверный" } });
    assert.equal(ctx.channel.status().paired, false);
    assert.equal(ctx.tg.sent().length, 0, "чужому чату с неверным кодом не отвечаем");

    await ctx.channel.handleUpdate({ update_id: 2, message: { message_id: 2, chat: { id: CHAT }, text: `/start ${pair.code}` } });
    const st = ctx.channel.status();
    assert.equal(st.paired, true);
    assert.equal(st.pairing, false);
    assert.equal(ctx.tg.sent().at(-1)?.body.chat_id, CHAT);

    // код одноразовый: второй чат с тем же кодом не перехватит привязку
    await ctx.channel.handleUpdate({ update_id: 3, message: { message_id: 3, chat: { id: STRANGER }, text: `/start ${pair.code}` } });
    const raw = JSON.parse(getSetting(ctx.db, "telegram")!) as { chat_id: number };
    assert.equal(raw.chat_id, CHAT);
  } finally {
    await ctx.cleanup();
  }
});

test("код привязки устаревает через 10 минут", async () => {
  let t = new Date("2026-11-28T10:00:00").getTime();
  const ctx = mk({ now: () => new Date(t) });
  try {
    await ctx.channel.setToken(BOT_TOKEN);
    const { code } = ctx.channel.pair();
    t += 11 * 60 * 1000;
    assert.equal(ctx.channel.status().pairing, false);
    await ctx.channel.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, text: `/start ${code}` } });
    assert.equal(ctx.channel.status().paired, false);
  } finally {
    await ctx.cleanup();
  }
});

test("отправка: заголовок, проект, текст, ссылка на сайт и подсказка у вопроса", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const [msg] = ctx.tg.sent();
    assert.ok(msg);
    assert.equal(msg.body.chat_id, CHAT);
    const text = String(msg.body.text);
    assert.deepEqual(text.split("\n"), [
      `Вопрос агента: ${ctx.tid}: Задача с вопросом`,
      "Проект: Кэлисти",
      "",
      "какую базу брать?",
      "",
      `http://127.0.0.1:4311/p/${ctx.project.id}/tasks/${ctx.tid}`,
      "",
      ANSWER_HINT,
    ]);

    // не вопрос — без подсказки
    await ctx.channel.sink.send({ ...question(ctx.project.id, ctx.tid), kind: "merged", title: "Влито" }, ON);
    assert.ok(!String(ctx.tg.sent()[1]!.body.text).includes(ANSWER_HINT));

    // канал выключен правилом или тихими часами — ничего не уходит
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), { app: true, browser: true, telegram: false });
    assert.equal(ctx.tg.sent().length, 2);
  } finally {
    await ctx.cleanup();
  }
});

test("без токена или чата отправки нет", async () => {
  const ctx = mk();
  try {
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    await ctx.channel.setToken(BOT_TOKEN);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    assert.equal(ctx.tg.sent().length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("ошибка отправки пишется в состояние без токена и не роняет; успех её снимает", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    ctx.tg.failSend("Forbidden: bot was blocked by the user");
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    let st = ctx.channel.status();
    assert.match(st.last_error ?? "", /blocked/);
    assert.ok(st.last_error_at);

    ctx.tg.failSend(null);
    ctx.tg.throwSend(new Error(`fetch failed: https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`));
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    st = ctx.channel.status();
    assert.match(st.last_error ?? "", /fetch failed/);
    assert.ok(!(st.last_error ?? "").includes(BOT_TOKEN));
    assert.ok(ctx.logs.every((l) => !l.includes(BOT_TOKEN)));
    assert.ok(ctx.logs.length >= 2);

    ctx.tg.throwSend(null);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    assert.equal(ctx.channel.status().last_error, null);
  } finally {
    await ctx.cleanup();
  }
});

test("ответ на вопрос: заметка от owner в журнал и снятие с паузы", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const qid = questionId(ctx);

    ctx.tg.updates.push([
      {
        update_id: 10,
        message: { message_id: 5, chat: { id: CHAT }, text: "бери sqlite", reply_to_message: { message_id: qid } },
      },
    ]);
    await ctx.channel.pollOnce();

    const task = getTask(ctx.db, ctx.project.id, ctx.tid)!;
    assert.equal(task.status, "new");
    const events = getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events;
    const note = events.find((e) => e.who === "owner" && e.text === "бери sqlite");
    assert.ok(note, "ответ виден в журнале");
    assert.ok(events.some((e) => e.kind === "resume"));
    const confirm = ctx.tg.sent().at(-1)!;
    assert.match(String(confirm.body.text), /снята с паузы/);
    assert.deepEqual(confirm.body.reply_parameters, { message_id: 5, allow_sending_without_reply: true });

    // смещение сохранено — то же обновление не разбирается повторно
    const getUpdates = ctx.tg.calls.filter((c) => c.method === "getUpdates");
    assert.equal(getUpdates[0]!.body.offset, 0);
    ctx.tg.updates.push([]);
    await ctx.channel.pollOnce();
    assert.equal(ctx.tg.calls.filter((c) => c.method === "getUpdates").at(-1)!.body.offset, 11);

    // повторный ответ: задача уже не на паузе — заметка пишется, resume не вызывается
    await ctx.channel.handleUpdate({
      update_id: 11,
      message: { message_id: 6, chat: { id: CHAT }, text: "и индекс добавь", reply_to_message: { message_id: qid } },
    });
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "new");
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /уже не на паузе/);
    assert.ok(getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.some((e) => e.text === "и индекс добавь"));
  } finally {
    await ctx.cleanup();
  }
});

test("чужой чат игнорируется: ни заметки, ни ответа", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const before = ctx.tg.sent().length;
    for (const text of ["бери sqlite", "/status", "привет"]) {
      await ctx.channel.handleUpdate({
        update_id: 20,
        message: { message_id: 7, chat: { id: STRANGER }, text, reply_to_message: { message_id: questionId(ctx) } },
      });
    }
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "hold");
    assert.ok(!getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.some((e) => e.who === "owner"));
    assert.equal(ctx.tg.sent().length, before);
  } finally {
    await ctx.cleanup();
  }
});

test("/status: кто работает и что ждёт; reply не на вопрос и обычный текст — подсказка", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    await ctx.channel.handleUpdate({ update_id: 30, message: { message_id: 8, chat: { id: CHAT }, text: "/status" } });
    const text = String(ctx.tg.sent().at(-1)!.body.text);
    assert.match(text, /Кэлисти/);
    assert.match(text, /dev-1 → SPR-32-SERVER-W/);
    assert.match(text, new RegExp(`ждёт: ${ctx.tid} — какую базу брать\\?`));

    await ctx.channel.handleUpdate({
      update_id: 31,
      message: { message_id: 9, chat: { id: CHAT }, text: "ок", reply_to_message: { message_id: 55555 } },
    });
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /не вопрос задачи/);
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "hold");

    await ctx.channel.handleUpdate({ update_id: 32, message: { message_id: 10, chat: { id: CHAT }, text: "привет" } });
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /ответьте \(reply\)/);
  } finally {
    await ctx.cleanup();
  }
});

test("опрос: ошибка getUpdates пишется в состояние, цикл повторяет и останавливается по stop", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    let fails = 2;
    const base = ctx.tg.fetchFn;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/getUpdates") && fails > 0) {
        fails--;
        throw new Error("network down");
      }
      return base(input, init);
    }) as typeof fetch;
    const ch = createTelegramChannel({ db: ctx.db, board: ctx.board, tokenFile: ctx.tokenFile, fetch: flaky, retryMs: 5 });
    ch.start();
    assert.equal(ch.polling(), true);
    for (let i = 0; i < 100 && fails > 0; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fails, 0, "после ошибки опрос повторён");
    assert.match(ch.status().last_error ?? "", /опрос: network down/);
    await ch.stop();
    assert.equal(ch.polling(), false);
  } finally {
    await ctx.cleanup();
  }
});

test("через notifier: пауза с вопросом уходит в Telegram, в тихие часы — нет", async () => {
  let hour = 12;
  const ctx = mk();
  const notifier = createNotifier({ db: ctx.db, bus: ctx.bus, now: () => new Date(2026, 10, 28, hour, 0, 0) });
  try {
    await paired(ctx);
    notifier.channels.register(ctx.channel.sink);
    setNotificationSettings(ctx.db, {
      rules: { hold_question: { app: true, browser: true, telegram: true } },
      quiet_hours: { from: "23:00", to: "08:00" },
    });
    ctx.bus.emit({
      type: "task.event",
      project_id: ctx.project.id,
      task_id: ctx.tid,
      event: { id: 1, task_id: ctx.tid, time: "2026-11-28 12:00", who: "dev-1", text: "HOLD: какую базу брать?", kind: "hold" },
    });
    for (let i = 0; i < 50 && ctx.tg.sent().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(ctx.tg.sent().length, 1);
    assert.match(String(ctx.tg.sent()[0]!.body.text), /какую базу брать/);

    hour = 2;
    ctx.bus.emit({
      type: "task.event",
      project_id: ctx.project.id,
      task_id: ctx.tid,
      event: { id: 2, task_id: ctx.tid, time: "2026-11-28 02:00", who: "lead", text: "снята с hold", kind: "resume" },
    });
    ctx.bus.emit({
      type: "task.event",
      project_id: ctx.project.id,
      task_id: ctx.tid,
      event: { id: 3, task_id: ctx.tid, time: "2026-11-28 02:00", who: "dev-1", text: "HOLD: ещё вопрос", kind: "hold" },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctx.tg.sent().length, 1, "тихие часы");
  } finally {
    notifier.dispose();
    await ctx.cleanup();
  }
});

test("удаление: файл токена убран, состояние сброшено, отправки нет", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    const st = await ctx.channel.remove();
    assert.equal(st.configured, false);
    assert.equal(st.paired, false);
    assert.equal(fs.existsSync(ctx.tokenFile), false);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    assert.equal(ctx.tg.sent().length, 0);
    // повторное удаление не падает
    await ctx.channel.remove();
  } finally {
    await ctx.cleanup();
  }
});

const ready = (project_id: number, task_id: string): Notification => ({
  ...question(project_id, task_id),
  kind: "ready_to_accept",
  title: `Готово к приёмке: ${task_id}: Задача с вопросом`,
  text: "закрыта",
});

const press = (ctx: ReturnType<typeof mk>, update_id: number, message_id: number, data: string, chat = CHAT) =>
  ctx.channel.handleUpdate({
    update_id,
    callback_query: { id: `cb-${update_id}`, from: { id: chat }, data, message: { message_id, chat: { id: chat }, text: "исходный текст" } },
  });

test("кнопки: вопрос с вариантами формирует inline_keyboard, без вариантов — нет кнопок", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    ctx.board.ask(ctx.project.id, ctx.tid, { question: "какую базу брать?", options: ["sqlite", "postgres"] });
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const msg = ctx.tg.sent().at(-1)!;
    assert.deepEqual(msg.body.reply_markup, {
      inline_keyboard: [[{ text: "1. sqlite", callback_data: "a:1" }], [{ text: "2. postgres", callback_data: "a:2" }]],
    });
    assert.ok(String(msg.body.text).endsWith(OPTIONS_HINT));

    // обычная пауза без вариантов — без кнопок, с прежней подсказкой
    ctx.board.hold(ctx.project.id, ctx.tid, "просто вопрос");
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const plain = ctx.tg.sent().at(-1)!;
    assert.equal(plain.body.reply_markup, undefined);
    assert.ok(String(plain.body.text).endsWith(ANSWER_HINT));
  } finally {
    await ctx.cleanup();
  }
});

test("кнопка варианта: заметка с выбранным вариантом в журнал, снятие с паузы, ответ на нажатие и новая подпись", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    ctx.board.ask(ctx.project.id, ctx.tid, { question: "какую базу брать?", options: ["sqlite", "postgres"] });
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const qid = questionId(ctx);

    ctx.tg.updates.push([
      {
        update_id: 40,
        callback_query: { id: "cb-40", data: "a:2", message: { message_id: qid, chat: { id: CHAT }, text: "вопрос" } },
      },
    ]);
    await ctx.channel.pollOnce();
    assert.deepEqual(ctx.tg.calls.find((c) => c.method === "getUpdates")!.body.allowed_updates, ["message", "edited_message", "callback_query"]);

    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "new");
    const events = getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events;
    assert.ok(events.some((e) => e.who === "owner" && e.text === "владелец: postgres"), "выбранный вариант в журнале");
    assert.ok(events.some((e) => e.kind === "resume"));

    const ack = ctx.tg.calls.find((c) => c.method === "answerCallbackQuery")!;
    assert.equal(ack.body.callback_query_id, "cb-40");
    assert.match(String(ack.body.text), /снята с паузы/);
    const edit = ctx.tg.calls.find((c) => c.method === "editMessageText")!;
    assert.equal(edit.body.message_id, qid);
    assert.match(String(edit.body.text), /^вопрос\n\n✅ Выбран вариант 2: postgres/);
    assert.deepEqual(edit.body.reply_markup, { inline_keyboard: [] });

    // повторное нажатие: задача уже не на паузе — в журнал ничего не пишется
    const before = getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.length;
    await press(ctx, 41, qid, "a:1");
    assert.equal(getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.length, before);
    assert.match(String(ctx.tg.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text), /уже не на паузе/);
  } finally {
    await ctx.cleanup();
  }
});

test("кнопки готовой задачи: ★5/★4 · Влить и На паузу; без очереди слияния — только пауза", async () => {
  const withMerge = mk({ status: "done", merge: true });
  const noMerge = mk({ status: "done" });
  try {
    await paired(withMerge);
    await withMerge.channel.sink.send(ready(withMerge.project.id, withMerge.tid), ON);
    assert.deepEqual(withMerge.tg.sent().at(-1)!.body.reply_markup, {
      inline_keyboard: [
        [
          { text: "★5 · Влить", callback_data: "m:5" },
          { text: "★4 · Влить", callback_data: "m:4" },
          { text: "На паузу", callback_data: "h" },
        ],
      ],
    });

    await paired(noMerge);
    await noMerge.channel.sink.send(ready(noMerge.project.id, noMerge.tid), ON);
    assert.deepEqual(noMerge.tg.sent().at(-1)!.body.reply_markup, { inline_keyboard: [[{ text: "На паузу", callback_data: "h" }]] });
  } finally {
    await withMerge.cleanup();
    await noMerge.cleanup();
  }
});

test("кнопка «★5 · Влить»: слияние через очередь и оценка владельца 5; повтор не вливает второй раз", async () => {
  const ctx = mk({ status: "done", merge: true });
  try {
    await paired(ctx);
    await ctx.channel.sink.send(ready(ctx.project.id, ctx.tid), ON);
    const st = JSON.parse(getSetting(ctx.db, "telegram")!) as { ready: { message_id: number }[] };
    const messageId = st.ready[0]!.message_id;

    await press(ctx, 50, messageId, "m:5");
    assert.deepEqual(ctx.merges, [ctx.tid]);
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.merged, "abc1234");
    const ratings = listTaskRatings(ctx.db, ctx.project.id, ctx.tid);
    assert.equal(ratings.length, 1);
    assert.equal(ratings[0]!.by_kind, "owner");
    assert.equal(ratings[0]!.stars, 5);
    assert.match(String(ctx.tg.calls.find((c) => c.method === "editMessageText")!.body.text), /Влита .*★5/);

    await press(ctx, 51, messageId, "m:4");
    assert.deepEqual(ctx.merges, [ctx.tid], "уже влитую не вливаем");
    assert.equal(listTaskRatings(ctx.db, ctx.project.id, ctx.tid)[0]!.stars, 5, "оценка не меняется");
  } finally {
    await ctx.cleanup();
  }
});

test("кнопка «На паузу»: пауза от владельца; чужой чат и устаревшая кнопка ничего не меняют", async () => {
  const ctx = mk({ status: "done", merge: true });
  try {
    await paired(ctx);
    await ctx.channel.sink.send(ready(ctx.project.id, ctx.tid), ON);
    const messageId = (JSON.parse(getSetting(ctx.db, "telegram")!) as { ready: { message_id: number }[] }).ready[0]!.message_id;

    await press(ctx, 60, messageId, "m:5", STRANGER);
    await press(ctx, 61, 99999, "m:5");
    assert.deepEqual(ctx.merges, []);
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "done");
    assert.match(String(ctx.tg.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text), /устарела/);

    await press(ctx, 62, messageId, "h");
    const task = getTask(ctx.db, ctx.project.id, ctx.tid)!;
    assert.equal(task.status, "hold");
    assert.equal(task.hold_reason, TG_HOLD_REASON);
    assert.ok(getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.some((e) => e.kind === "hold_owner"));
    assert.match(String(ctx.tg.calls.find((c) => c.method === "editMessageText")!.body.text), /на паузу/);
  } finally {
    await ctx.cleanup();
  }
});

test("старое состояние без поля ready читается", async () => {
  const ctx = mk();
  try {
    await paired(ctx);
    const raw = JSON.parse(getSetting(ctx.db, "telegram")!) as Record<string, unknown>;
    delete raw.ready;
    ctx.db.prepare("UPDATE settings SET value = ? WHERE key = 'telegram'").run(JSON.stringify(raw));
    assert.equal(ctx.channel.status().paired, true);
    await press(ctx, 70, 1, "h");
    assert.match(String(ctx.tg.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text), /устарела/);
  } finally {
    await ctx.cleanup();
  }
});

test("scrubToken вырезает токен из текста", () => {
  assert.equal(scrubToken(`x bot${BOT_TOKEN}/getMe y`), "x bot***/getMe y");
  assert.equal(scrubToken("abc", "abc"), "***");
});

test("голос: скачивание через getFile, ffmpeg + whisper-cli, ответ «(голосом)» в журнал, снятие паузы и расшифровка в чат", async () => {
  const voiceTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-tg-voice-"));
  const procCalls: { bin: string; args: string[] }[] = [];
  const ctx = mk({
    voice: {
      tmpDir: voiceTmp,
      whisperModel: null,
      detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/usr/local/bin/whisper-cli" }, ffmpeg: "/usr/local/bin/ffmpeg" }),
      run: async (bin, args) => {
        procCalls.push({ bin, args });
        if (bin.endsWith("ffmpeg")) {
          fs.writeFileSync(args.at(-1)!, "wav-16k-mono");
          return { stdout: "", stderr: "" };
        }
        const ofIdx = args.indexOf("-of");
        fs.writeFileSync(`${args[ofIdx + 1]}.txt`, "Бери SQLite\n");
        return { stdout: "", stderr: "" };
      },
    },
  });
  try {
    await paired(ctx);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const qid = questionId(ctx);
    ctx.tg.files.set("voice-1", { file_path: "voice/file_1.oga", data: Buffer.from("ogg-opus-bytes") });

    await ctx.channel.handleUpdate({
      update_id: 50,
      message: {
        message_id: 41,
        chat: { id: CHAT },
        voice: { file_id: "voice-1", duration: 9, mime_type: "audio/ogg" },
        reply_to_message: { message_id: qid },
      },
    });

    // вызваны getFile, download, ffmpeg и whisper-cli
    assert.ok(ctx.tg.calls.some((c) => c.method === "getFile" && c.body.file_id === "voice-1"));
    assert.ok(ctx.tg.calls.some((c) => c.method === "download" && c.body.file_path === "voice/file_1.oga"));
    assert.equal(procCalls.length, 2);
    assert.ok(procCalls[0]!.bin.endsWith("ffmpeg"));
    assert.ok(procCalls[1]!.bin.endsWith("whisper-cli"));
    assert.deepEqual(fs.readdirSync(voiceTmp), [], "временные аудиофайлы удалены");

    // задача снята с паузы, в журнале — текст с пометкой «(голосом)»
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "new");
    const events = getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events;
    assert.ok(events.some((e) => e.who === "owner" && e.text === "Бери SQLite (голосом)"));
    assert.ok(events.some((e) => e.kind === "resume"));

    // в чате — расшифровка и подтверждение снятия с паузы
    const reply = ctx.tg.sent().at(-1)!;
    assert.match(String(reply.body.text), /Расшифровка: «Бери SQLite»/);
    assert.match(String(reply.body.text), /снята с паузы/);
    assert.deepEqual(reply.body.reply_parameters, { message_id: 41, allow_sending_without_reply: true });

    // повторный голосовой ответ, когда задача уже не на паузе
    await ctx.channel.handleUpdate({
      update_id: 51,
      message: {
        message_id: 42,
        chat: { id: CHAT },
        voice: { file_id: "voice-1", duration: 120, mime_type: "audio/ogg" },
        reply_to_message: { message_id: qid },
      },
    });
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "new");
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /Расшифровка: «Бери SQLite»/);
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /уже не на паузе/);
  } finally {
    fs.rmSync(voiceTmp, { recursive: true, force: true });
    await ctx.cleanup();
  }
});

test("голос: без whisper или ffmpeg — понятный ответ, задача не трогается, файл не качается", async () => {
  for (const tools of [
    { whisper: null, ffmpeg: "/usr/bin/ffmpeg" },
    { whisper: { kind: "whisper" as const, bin: "/usr/bin/whisper" }, ffmpeg: null },
  ]) {
    let ran = 0;
    const ctx = mk({
      voice: {
        detectTools: () => tools,
        run: async () => {
          ran++;
          return { stdout: "", stderr: "" };
        },
      },
    });
    try {
      await paired(ctx);
      await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
      const qid = questionId(ctx);
      ctx.tg.files.set("voice-2", { file_path: "voice/file_2.oga", data: Buffer.from("ogg") });

      await ctx.channel.handleUpdate({
        update_id: 60,
        message: {
          message_id: 51,
          chat: { id: CHAT },
          voice: { file_id: "voice-2", duration: 15 },
          reply_to_message: { message_id: qid },
        },
      });

      assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "hold");
      assert.ok(!getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.some((e) => e.who === "owner"));
      assert.equal(ctx.tg.calls.some((c) => c.method === "getFile"), false, "getFile не вызывается");
      assert.equal(ran, 0, "процессы не запускаются");
      assert.equal(String(ctx.tg.sent().at(-1)!.body.text), VOICE_NOT_CONFIGURED);
    } finally {
      await ctx.cleanup();
    }
  }
});

test("голос: длиннее 2 минут — отказ, задача без изменений; ошибка скачивания не светит токен", async () => {
  let ran = 0;
  const ctx = mk({
    voice: {
      whisperModel: null,
      detectTools: () => ({ whisper: { kind: "whisper-cli", bin: "/bin/whisper-cli" }, ffmpeg: "/bin/ffmpeg" }),
      run: async () => {
        ran++;
        return { stdout: "", stderr: "" };
      },
    },
  });
  try {
    await paired(ctx);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const qid = questionId(ctx);
    ctx.tg.files.set("voice-long", { file_path: "voice/long.oga", data: Buffer.from("ogg") });

    // 121 с — отказ до getFile и процессов
    await ctx.channel.handleUpdate({
      update_id: 70,
      message: {
        message_id: 61,
        chat: { id: CHAT },
        voice: { file_id: "voice-long", duration: 121 },
        reply_to_message: { message_id: qid },
      },
    });
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "hold");
    assert.ok(!getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events.some((e) => e.who === "owner"));
    assert.equal(ctx.tg.calls.some((c) => c.method === "getFile"), false);
    assert.equal(ran, 0);
    assert.equal(String(ctx.tg.sent().at(-1)!.body.text), VOICE_TOO_LONG);

    // сбой скачивания файла: токен вырезан из состояния и лога, задача на паузе
    ctx.tg.throwDownload(new Error(`fetch failed: https://api.telegram.org/file/bot${BOT_TOKEN}/voice/long.oga`));
    await ctx.channel.handleUpdate({
      update_id: 71,
      message: {
        message_id: 62,
        chat: { id: CHAT },
        voice: { file_id: "voice-long", duration: 10 },
        reply_to_message: { message_id: qid },
      },
    });
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "hold");
    assert.ok(!(ctx.channel.status().last_error ?? "").includes(BOT_TOKEN));
    assert.ok(ctx.logs.every((l) => !l.includes(BOT_TOKEN)));
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /Не удалось скачать/);

    // пустая речь — задача остаётся на паузе
    ctx.tg.throwDownload(null);
    await ctx.channel.handleUpdate({
      update_id: 72,
      message: {
        message_id: 63,
        chat: { id: CHAT },
        voice: { file_id: "voice-long", duration: 4 },
        reply_to_message: { message_id: qid },
      },
    });
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "hold");
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /Не удалось распознать/);
  } finally {
    await ctx.cleanup();
  }
});

/** Поддельный Jev: один ответ на вопрос `option`, запросы запоминаются. */
function fakeJev(choice: string, confidence: number) {
  const asked: unknown[] = [];
  const client: JevClient = {
    async ask(state) {
      asked.push(state);
      return { option: { type: "choice", choice, confidence } as JevAnswer };
    },
  };
  return { client, asked };
}

test("Jev: ответ текстом «давай второй» на вопрос с вариантами — как кнопка варианта 2", async () => {
  const jev = fakeJev("option_2", 0.93);
  const ctx = mk({ jev: jev.client });
  try {
    await paired(ctx);
    ctx.board.ask(ctx.project.id, ctx.tid, { question: "какую базу брать?", options: ["sqlite", "postgres"] });
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    const qid = questionId(ctx);
    await ctx.channel.handleUpdate({
      update_id: 70,
      message: { message_id: 8, chat: { id: CHAT }, text: "давай второй", reply_to_message: { message_id: qid } },
    });
    assert.deepEqual(jev.asked[0], { question: "какую базу брать?", options: ["sqlite", "postgres"], reply: "давай второй" });
    assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "new");
    const events = getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events;
    assert.ok(events.some((e) => e.who === "owner" && e.text === "владелец: postgres — давай второй"));
    assert.ok(events.some((e) => e.who === "sheber" && e.text === "ответ из Telegram понят как вариант 2: оценка Jev, уверенность 93%"));
    assert.match(String(ctx.tg.sent().at(-1)!.body.text), /^Понял как вариант 2: postgres\./);
  } finally {
    await ctx.cleanup();
  }
});

test("Jev: «другое» или неуверенный ответ — как раньше, заметкой; без вариантов Jev не спрашивают", async () => {
  for (const [choice, conf] of [["other", 0.99], ["option_1", 0.6]] as const) {
    const jev = fakeJev(choice, conf);
    const ctx = mk({ jev: jev.client });
    try {
      await paired(ctx);
      ctx.board.ask(ctx.project.id, ctx.tid, { question: "какую базу брать?", options: ["sqlite", "postgres"] });
      await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
      await ctx.channel.handleUpdate({
        update_id: 71,
        message: { message_id: 9, chat: { id: CHAT }, text: "а что быстрее?", reply_to_message: { message_id: questionId(ctx) } },
      });
      const events = getTaskDetail(ctx.db, ctx.project.id, ctx.tid)!.events;
      assert.ok(events.some((e) => e.who === "owner" && e.text === "а что быстрее?"));
      assert.equal(getTask(ctx.db, ctx.project.id, ctx.tid)!.status, "new");
    } finally {
      await ctx.cleanup();
    }
  }
  const jev = fakeJev("option_1", 0.99);
  const ctx = mk({ jev: jev.client });
  try {
    await paired(ctx);
    await ctx.channel.sink.send(question(ctx.project.id, ctx.tid), ON);
    await ctx.channel.handleUpdate({
      update_id: 72,
      message: { message_id: 10, chat: { id: CHAT }, text: "бери sqlite", reply_to_message: { message_id: questionId(ctx) } },
    });
    assert.equal(jev.asked.length, 0);
  } finally {
    await ctx.cleanup();
  }
});
