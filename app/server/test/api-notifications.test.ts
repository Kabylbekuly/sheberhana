import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  CreateProjectSchema,
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_TELEGRAM_STATUS,
  TelegramPairSchema,
  TelegramStatusSchema,
  NotificationPageSchema,
  NotificationReadAllResultSchema,
  NotificationSchema,
  NotificationSettingsSchema,
  NotificationUnreadCountSchema,
  ServerEventSchema,
} from "@sheberhana/shared";
import type { ServerEvent, TaskEventKind } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertNotification } from "../src/db/notifications.ts";
import { insertProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { getTask, getTaskDetail, insertTask } from "../src/db/tasks.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function mk() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, bus, token: TOKEN, version: "t" });
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-api-notif" }),
    "2026-11-28 00:00",
  );
  return { db, bus, app, project };
}

type App = ReturnType<typeof mk>["app"];

const get = (app: App, url: string) => app.inject({ method: "GET", url, headers: AUTH });
const post = (app: App, url: string, payload?: unknown) =>
  app.inject({
    method: "POST",
    url,
    headers: AUTH,
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
const put = (app: App, url: string, payload: unknown) =>
  app.inject({ method: "PUT", url, headers: AUTH, payload: payload as Record<string, unknown> });

test("без токена — 401 на всех маршрутах уведомлений", async () => {
  const { app, db } = mk();
  try {
    for (const url of ["/api/notifications", "/api/notifications/unread-count", "/api/notifications/settings"]) {
      assert.equal((await app.inject({ url })).statusCode, 401);
    }
    assert.equal((await app.inject({ method: "POST", url: "/api/notifications/1/read" })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/notifications/read-all" })).statusCode, 401);
    assert.equal((await app.inject({ method: "PUT", url: "/api/notifications/settings", payload: {} })).statusCode, 401);
  } finally {
    await app.close();
    db.close();
  }
});

test("лента, курсор before, фильтр unread=1, прочитано и read-all", async () => {
  const { app, db, project } = mk();
  try {
    const n1 = insertNotification(db, {
      kind: "hold_question",
      project_id: project.id,
      task_id: "SPR-32-SERVER-1",
      title: "Первый",
      text: "текст 1",
      url: `/p/${project.id}/tasks/SPR-32-SERVER-1`,
      time: "2026-11-28 10:00:00",
      channels: ["app", "browser"],
    });
    const n2 = insertNotification(db, {
      kind: "failed",
      project_id: project.id,
      task_id: "SPR-32-SERVER-2",
      title: "Второй",
      text: "текст 2",
      url: `/p/${project.id}/tasks/SPR-32-SERVER-2`,
      time: "2026-11-28 10:01:00",
      channels: ["app", "browser"],
    });
    const n3 = insertNotification(db, {
      kind: "merged",
      project_id: project.id,
      task_id: "SPR-32-SERVER-3",
      title: "Третий",
      text: "текст 3",
      url: `/p/${project.id}/tasks/SPR-32-SERVER-3`,
      time: "2026-11-28 10:02:00",
      channels: ["app"],
    });

    // счётчик непрочитанных
    assert.equal(NotificationUnreadCountSchema.parse((await get(app, "/api/notifications/unread-count")).json()).count, 3);

    // пагинация: limit=2 → n3, n2 и next_before = n2.id
    const page1 = NotificationPageSchema.parse((await get(app, "/api/notifications?limit=2")).json());
    assert.deepEqual(page1.items.map((i) => i.id), [n3.id, n2.id]);
    assert.equal(page1.next_before, n2.id);

    const page2 = NotificationPageSchema.parse((await get(app, `/api/notifications?limit=2&before=${page1.next_before}`)).json());
    assert.deepEqual(page2.items.map((i) => i.id), [n1.id]);
    assert.equal(page2.next_before, null);

    // отметить одно прочитанным: исчезает из unread=1
    const readRes = await post(app, `/api/notifications/${n2.id}/read`);
    assert.equal(readRes.statusCode, 200);
    assert.equal(NotificationSchema.parse(readRes.json()).read, true);

    const unread = NotificationPageSchema.parse((await get(app, "/api/notifications?unread=1")).json());
    assert.deepEqual(unread.items.map((i) => i.id), [n3.id, n1.id]);
    assert.equal(NotificationUnreadCountSchema.parse((await get(app, "/api/notifications/unread-count")).json()).count, 2);

    // неизвестный id → 404, кривой → 400
    assert.equal((await post(app, "/api/notifications/9999/read")).statusCode, 404);
    assert.equal((await post(app, "/api/notifications/abc/read")).statusCode, 400);
    assert.equal((await get(app, "/api/notifications?limit=999")).statusCode, 400);

    // прочитать всё
    const readAll = NotificationReadAllResultSchema.parse((await post(app, "/api/notifications/read-all")).json());
    assert.equal(readAll.updated, 2);
    assert.equal(NotificationUnreadCountSchema.parse((await get(app, "/api/notifications/unread-count")).json()).count, 0);
    assert.deepEqual(NotificationPageSchema.parse((await get(app, "/api/notifications?unread=1")).json()).items, []);
  } finally {
    await app.close();
    db.close();
  }
});

test("настройки уведомлений: значения по умолчанию, запись и чтение, 400 на ошибку", async () => {
  const { app, db } = mk();
  try {
    const { telegram: tgDef, ...def } = NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json());
    assert.deepEqual(def, DEFAULT_NOTIFICATION_SETTINGS);
    // без опции telegram в buildApp канал выключен
    assert.deepEqual(tgDef, DEFAULT_TELEGRAM_STATUS);

    const next = {
      rules: {
        ...def.rules,
        merged: { app: true, browser: true, telegram: true },
      },
      quiet_hours: { from: "23:00", to: "08:00" },
      projects: [1, 2],
    };
    const withTg = { ...next, telegram: DEFAULT_TELEGRAM_STATUS };
    const saved = await put(app, "/api/notifications/settings", next);
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(NotificationSettingsSchema.parse(saved.json()), withTg);
    assert.deepEqual(NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json()), withTg);

    // состояние Telegram в теле PUT игнорируется (только для чтения)
    const echoed = await put(app, "/api/notifications/settings", {
      ...next,
      telegram: { ...DEFAULT_TELEGRAM_STATUS, configured: true, paired: true, bot: "x" },
    });
    assert.equal(echoed.statusCode, 200);
    assert.deepEqual(NotificationSettingsSchema.parse(echoed.json()), withTg);
    assert.ok(!(getSetting(db, "notifications") ?? "").includes("telegram\":{"));

    const bad = await put(app, "/api/notifications/settings", { ...next, quiet_hours: { from: "99:00", to: "08:00" } });
    assert.equal(bad.statusCode, 400);
    // прошлые настройки целы
    assert.deepEqual(NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json()), withTg);
  } finally {
    await app.close();
    db.close();
  }
});

test("настройки, сохранённые до вида room_digest: GET даёт его правило по умолчанию, прочие правила целы; ленту с room_digest отдаёт", async () => {
  const { app, db, project } = mk();
  try {
    // так лежали настройки до SPR-50: семь видов, у ready_to_accept выключен браузер, тихие часы
    const old = {
      rules: {
        hold_question: { app: true, browser: true, telegram: true },
        failed: { app: true, browser: true, telegram: false },
        ready_to_accept: { app: true, browser: false, telegram: false },
        merged: { app: true, browser: false, telegram: false },
        quota_warn: { app: true, browser: false, telegram: false },
        runners_idle: { app: true, browser: false, telegram: false },
        orchestra_waiting: { app: true, browser: false, telegram: false },
      },
      quiet_hours: { from: "23:00", to: "08:00" },
      projects: [],
    };
    setSetting(db, "notifications", JSON.stringify(old));
    const got = NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json());
    assert.deepEqual(got.rules.room_digest, { app: true, browser: false, telegram: true });
    assert.deepEqual(got.rules.ready_to_accept, { app: true, browser: false, telegram: false });
    assert.deepEqual(got.rules.hold_question, { app: true, browser: true, telegram: true });
    assert.deepEqual(got.quiet_hours, { from: "23:00", to: "08:00" });

    // выключить Telegram у сводки — сохраняется отдельно от приёмки
    const saved = await put(app, "/api/notifications/settings", {
      ...old,
      rules: { ...old.rules, room_digest: { app: true, browser: false, telegram: false } },
    });
    assert.equal(saved.statusCode, 200);
    const after = NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json());
    assert.deepEqual(after.rules.room_digest, { app: true, browser: false, telegram: false });
    assert.deepEqual(after.rules.ready_to_accept, { app: true, browser: false, telegram: false });

    insertNotification(db, { kind: "room_digest", project_id: project.id, title: "Сводка чата: утро · p", text: "x", url: `/p/${project.id}/room`, time: "2026-12-01 09:00:00", channels: ["app"] });
    const feed = NotificationPageSchema.parse((await get(app, "/api/notifications")).json());
    assert.deepEqual(feed.items.map((n) => n.kind), ["room_digest"]);
  } finally {
    await app.close();
    db.close();
  }
});

test("события паузы, ошибки проверки, готовой невлитой задачи и влития → лента и сокет notification", async () => {
  const { app, db, bus, project } = mk();
  try {
    const tid = "SPR-32-SERVER-E2E";
    insertTask(
      db,
      {
        id: tid,
        project_id: project.id,
        title: "Сквозная задача",
        sprint: 32,
        area: "SERVER",
        priority: "P1",
        status: "work",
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

    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${TOKEN}`);
      s.onopen = () => resolve(s);
      s.onerror = () => reject(new Error("ws не открылся"));
    });
    const received: Extract<ServerEvent, { type: "notification" }>[] = [];
    ws.onmessage = (m) => {
      const ev = ServerEventSchema.parse(JSON.parse(String(m.data)));
      if (ev.type === "notification") received.push(ev);
    };
    // дать fastify-websocket зарегистрировать подписчика
    await new Promise((r) => setTimeout(r, 50));

    let seq = 1;
    const fire = (kind: TaskEventKind, text: string, who = "dev-1") =>
      bus.emit({
        type: "task.event",
        project_id: project.id,
        task_id: tid,
        event: { id: seq++, task_id: tid, time: "2026-11-28 10:00", who, text, kind },
      });

    fire("hold", "HOLD: нужен ответ владельца");
    fire("check_failed", "закрытие отклонено: проверка из поля check не прошла", "sheber");
    fire("done", "готово, проверка check прошла");
    fire("merged", "влита в main (коммит deadbeef)", "sheber");

    for (let i = 0; i < 50 && received.length < 4; i++) await new Promise((r) => setTimeout(r, 20));
    ws.close();

    assert.deepEqual(
      received.map((e) => e.notification.kind),
      ["hold_question", "failed", "ready_to_accept", "merged"],
    );

    const feed = NotificationPageSchema.parse((await get(app, "/api/notifications")).json());
    assert.deepEqual(
      feed.items.map((n) => n.kind).reverse(),
      ["hold_question", "failed", "ready_to_accept", "merged"],
    );
  } finally {
    await app.close();
    db.close();
  }
});

// ---- Telegram ----

const BOT_TOKEN = "123456789:AAFakeTokenForApiTests_abcdefghijklmn";
const CHAT = 4242;

/** Поддельный Bot API: getUpdates ждёт обновления из очереди или отмены опроса. */
function fakeBotApi() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const updates: unknown[][] = [];
  let messageId = 500;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (method === "getMe") {
      if (!url.includes(BOT_TOKEN)) {
        return new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), { status: 401 });
      }
      return ok({ id: 1, is_bot: true, username: "sheber_bot" });
    }
    if (method === "sendMessage") return ok({ message_id: messageId++, chat: { id: body.chat_id } });
    if (method === "getUpdates") {
      // длинный опрос: ждём, пока появится обновление, или отмены
      return new Promise<Response>((resolve, reject) => {
        const timer = setInterval(() => {
          const batch = updates.shift();
          if (!batch) return;
          clearInterval(timer);
          resolve(ok(batch));
        }, 2);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(timer);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls, updates, sent: () => calls.filter((c) => c.method === "sendMessage") };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), what);
}

const del = (app: App, url: string) => app.inject({ method: "DELETE", url, headers: AUTH });

test("Telegram: без опции канала маршруты отвечают 409, без токена — 401", async () => {
  const { app, db } = mk();
  try {
    assert.equal((await app.inject({ method: "PUT", url: "/api/notifications/telegram", payload: { token: BOT_TOKEN } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/notifications/telegram/pair" })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/notifications/telegram/test" })).statusCode, 401);
    assert.equal((await app.inject({ method: "DELETE", url: "/api/notifications/telegram" })).statusCode, 401);
    assert.equal((await put(app, "/api/notifications/telegram", { token: BOT_TOKEN })).statusCode, 409);
    assert.equal((await post(app, "/api/notifications/telegram/pair")).statusCode, 409);
  } finally {
    await app.close();
    db.close();
  }
});

test("Telegram: токен → привязка → пробное сообщение → вопрос → ответ снимает паузу → перезапуск → удаление", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-tg-"));
  const tokenFile = path.join(dir, "telegram-token");
  const api = fakeBotApi();
  const db = openDb(":memory:");
  const telegram = { tokenFile, siteUrl: "http://127.0.0.1:4311", fetch: api.fetchFn, retryMs: 5 };
  let bus = new EventBus();
  let app = buildApp({ db, bus, token: TOKEN, version: "t", telegram });
  try {
    const project = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-api-tg" }), "2026-11-28 00:00");
    const tid = "SPR-32-SERVER-TG";
    insertTask(
      db,
      {
        id: tid,
        project_id: project.id,
        title: "Вопрос",
        sprint: 32,
        area: "SERVER",
        priority: "P1",
        status: "hold",
        hold_reason: "какой порт?",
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

    // неверный токен: 400, файла нет, токена нет в ответе
    const badToken = "123456789:AAWrongTokenWrongTokenWrong_xyz";
    const rejected = await put(app, "/api/notifications/telegram", { token: badToken });
    assert.equal(rejected.statusCode, 400);
    assert.ok(!rejected.body.includes(badToken));
    assert.equal(fs.existsSync(tokenFile), false);
    assert.equal((await put(app, "/api/notifications/telegram", { token: "не токен" })).statusCode, 400);

    // без токена пробное и привязка — 409
    assert.equal((await post(app, "/api/notifications/telegram/test")).statusCode, 409);
    assert.equal((await post(app, "/api/notifications/telegram/pair")).statusCode, 409);

    const saved = await put(app, "/api/notifications/telegram", { token: BOT_TOKEN });
    assert.equal(saved.statusCode, 200);
    assert.ok(!saved.body.includes(BOT_TOKEN));
    const st = TelegramStatusSchema.parse(saved.json());
    assert.equal(st.bot, "sheber_bot");
    assert.equal(st.configured, true);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal((await post(app, "/api/notifications/telegram/test")).statusCode, 409, "чат ещё не привязан");

    // привязка: код приходит боту через опрос
    const pairRes = await post(app, "/api/notifications/telegram/pair");
    assert.equal(pairRes.statusCode, 200);
    const pair = TelegramPairSchema.parse(pairRes.json());
    assert.ok(!pairRes.body.includes(BOT_TOKEN));
    api.updates.push([{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, text: `/start ${pair.code}` } }]);
    await until(() => api.sent().length > 0, "бот ответил на привязку");
    const settings = NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json());
    assert.equal(settings.telegram?.paired, true);
    assert.equal(settings.telegram?.bot, "sheber_bot");
    assert.ok(!JSON.stringify(settings).includes(BOT_TOKEN));

    const probe = await post(app, "/api/notifications/telegram/test");
    assert.equal(probe.statusCode, 200);
    assert.match(String(api.sent().at(-1)!.body.text), /Проверка связи/);
    assert.equal(api.sent().at(-1)!.body.chat_id, CHAT);

    // пауза с вопросом → сообщение в чат
    const { telegram: _t, ...plain } = NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json());
    await put(app, "/api/notifications/settings", {
      ...plain,
      rules: { ...plain.rules, hold_question: { app: true, browser: true, telegram: true } },
    });
    const before = api.sent().length;
    bus.emit({
      type: "task.event",
      project_id: project.id,
      task_id: tid,
      event: { id: 1, task_id: tid, time: "2026-11-28 10:00", who: "dev-1", text: "HOLD: какой порт?", kind: "hold" },
    });
    await until(() => api.sent().length > before, "вопрос ушёл в Telegram");
    const qmsg = api.sent().at(-1)!;
    assert.match(String(qmsg.body.text), /какой порт\?/);
    assert.ok(String(qmsg.body.text).includes(`http://127.0.0.1:4311/p/${project.id}/tasks/${tid}`));
    const qid = 500 + api.sent().length - 1;

    // ответ на вопрос → журнал и снятие с паузы
    api.updates.push([
      { update_id: 2, message: { message_id: 2, chat: { id: CHAT }, text: "4310", reply_to_message: { message_id: qid } } },
    ]);
    await until(() => getTask(db, project.id, tid)?.status === "new", "задача снята с паузы");
    assert.ok(getTaskDetail(db, project.id, tid)!.events.some((e) => e.who === "owner" && e.text === "4310"));

    // перезапуск: токен и чат настроены — опрос стартует сам, со смещения после разобранных обновлений
    await app.close();
    bus = new EventBus();
    const polls = api.calls.filter((c) => c.method === "getUpdates").length;
    app = buildApp({ db, bus, token: TOKEN, version: "t", telegram });
    await until(() => api.calls.filter((c) => c.method === "getUpdates").length > polls, "опрос после перезапуска");
    assert.equal(api.calls.filter((c) => c.method === "getUpdates").at(-1)!.body.offset, 3);

    const removed = await del(app, "/api/notifications/telegram");
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(TelegramStatusSchema.parse(removed.json()), DEFAULT_TELEGRAM_STATUS);
    assert.equal(fs.existsSync(tokenFile), false);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Telegram: без привязанного чата опрос при старте не запускается", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-tg-"));
  const tokenFile = path.join(dir, "telegram-token");
  fs.writeFileSync(tokenFile, BOT_TOKEN, { mode: 0o600 });
  const api = fakeBotApi();
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "t", telegram: { tokenFile, fetch: api.fetchFn } });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(api.calls.length, 0);
    const st = NotificationSettingsSchema.parse((await get(app, "/api/notifications/settings")).json()).telegram;
    assert.equal(st?.configured, true);
    assert.equal(st?.paired, false);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
