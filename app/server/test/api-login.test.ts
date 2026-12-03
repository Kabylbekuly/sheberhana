import { test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { CreateProjectSchema, ProjectSchema } from "@sheberhana/shared";
import type { Actor } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { actorOf } from "../src/api/users.ts";
import { USER_COOKIE, registeredRoutes } from "../src/auth/guard.ts";
import { USER_ROUTES, userRoute } from "../src/auth/permissions.ts";
import { LOGIN_CODE_TTL_MS, issueLoginCode, secretHash } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { listAudit } from "../src/db/audit.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember, patchUser } from "../src/db/users.ts";
import { LOGIN_UNKNOWN, withLoginCommand } from "../src/rooms/telegram-login.ts";
import type { TgUpdate } from "../src/notify/telegram.ts";

// Вход людей по ссылке из Telegram и права по роли (SPR-46-SERVER-USER_LOGIN). Telegram — подставной callApi.

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;
const T0 = "2026-12-02 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/Users/owner/${name}`, check: "npm test", review: false }), "2026-12-02 10:00").id;
  const pa = project("alpha");
  const pb = project("beta");
  const anya = createUser(db, { name: "Аня", time: T0 });
  const borya = createUser(db, { name: "Боря", time: T0 });
  const vera = createUser(db, { name: "Вера", time: T0 });
  db.prepare("UPDATE users SET telegram_user_id = ? WHERE id = ?").run(1001, anya.id);
  db.prepare("UPDATE users SET telegram_user_id = ? WHERE id = ?").run(1002, borya.id);
  db.prepare("UPDATE users SET telegram_user_id = ? WHERE id = ?").run(1003, vera.id);
  ensureProjectMember(db, { project_id: pa, user_id: anya.id, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pa, user_id: borya.id, role: "viewer", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pb, user_id: vera.id, role: "member", time: T0, added_by: 1 });
  // Аня — участник-человек чата проекта alpha (как после /join)
  const room = ensureProjectRoom(db, pa, "alpha", T0);
  addMember(db, { room_id: room.id, kind: "human", name: "Аня", role: "tester" });
  db.prepare("UPDATE room_members SET user_id = ? WHERE room_id = ? AND name = 'Аня'").run(anya.id, room.id);

  const sent: { chat_id: number; text: string }[] = [];
  const hook = withLoginCommand(null, {
    db,
    siteUrl: SITE + "/",
    api: {
      async callApi<T>(method: string, body: Record<string, unknown>): Promise<T> {
        assert.equal(method, "sendMessage");
        sent.push({ chat_id: Number(body.chat_id), text: String(body.text) });
        return {} as T;
      },
    },
  });
  return { db, bus, app, pa, pb, anya: anya.id, borya: borya.id, vera: vera.id, hook, sent };
}

type S = ReturnType<typeof setup>;

function dm(from: number, text: string): TgUpdate {
  return { update_id: 1, message: { message_id: 1, chat: { id: from, type: "private" }, from: { id: from }, text } };
}

/** `/login` в личке → код из ссылки. */
async function botLink(s: S, telegramId: number): Promise<string> {
  await s.hook.onRoomUpdate(dm(telegramId, "/login"));
  const text = s.sent.at(-1)!.text;
  const m = new RegExp(`${SITE.replace(/\./g, "\\.")}/login/([A-Za-z0-9_-]+)`).exec(text);
  assert.ok(m, text);
  return m[1]!;
}

async function openLink(app: FastifyInstance, code: string) {
  return app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Firefox" } });
}

/** Вход: ссылка из бота → кука. */
async function login(s: S, telegramId: number): Promise<string> {
  const res = await openLink(s.app, await botLink(s, telegramId));
  assert.equal(res.statusCode, 302, res.body);
  const cookie = String(res.headers["set-cookie"]);
  const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(cookie);
  assert.ok(m, cookie);
  return m[1]!;
}

function as(s: S, secret: string) {
  return async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown, extra: Record<string, string> = {}) => {
    const res = await s.app.inject({
      method,
      url,
      headers: { host: HOST, origin: SITE, cookie: `${USER_COOKIE}=${secret}`, ...extra },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : undefined, headers: res.headers };
  };
}

function owner(s: S) {
  return async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const res = await s.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : undefined };
  };
}

test("вход: /login → ссылка → кука → свои проекты без путей машины; повтор и просроченная ссылка — отказ", async () => {
  const s = setup();
  try {
    const code = await botLink(s, 1001);
    assert.match(s.sent.at(-1)!.text, /10 минут/);
    const res = await openLink(s.app, code);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, "/");
    assert.equal(res.headers["cache-control"], "no-store");
    const cookie = String(res.headers["set-cookie"]);
    // через tailnet — Secure; HttpOnly, SameSite=Strict, 30 дней
    for (const part of ["HttpOnly", "SameSite=Strict", "Secure", `Max-Age=${30 * 24 * 3600}`, "Path=/"]) assert.ok(cookie.includes(part), cookie);
    const secret = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(cookie)![1]!;

    const list = await as(s, secret)("GET", "/api/projects");
    assert.equal(list.status, 200);
    const projects = ProjectSchema.array().parse(list.body);
    assert.deepEqual(
      projects.map((p) => p.name),
      ["alpha"],
    );
    assert.equal(projects[0]!.path, "/");
    assert.equal(projects[0]!.check, "");
    const one = await as(s, secret)("GET", `/api/projects/${s.pa}`);
    assert.equal(one.status, 200);
    assert.equal((one.body as { path: string }).path, "/");

    // повтор той же ссылки — отказ
    const again = await openLink(s.app, code);
    assert.equal(again.statusCode, 403);
    assert.equal(again.headers["set-cookie"], undefined);
    // просроченная (выдана 11 минут назад) — отказ
    const old = issueLoginCode(s.db, s.anya, Date.now() - LOGIN_CODE_TTL_MS - 60_000).code;
    assert.equal((await openLink(s.app, old)).statusCode, 403);
    // HEAD (предпросмотр ссылки) код не тратит и не входит
    const fresh = await botLink(s, 1001);
    const head = await s.app.inject({ method: "HEAD", url: `/login/${fresh}`, headers: { host: HOST } });
    assert.ok(!String(head.headers["set-cookie"] ?? "").includes(USER_COOKIE));
    assert.equal((await openLink(s.app, fresh)).statusCode, 302);
    // новая ссылка гасит прежнюю неиспользованную
    const first = await botLink(s, 1001);
    await botLink(s, 1001);
    assert.equal((await openLink(s.app, first)).statusCode, 403);
    // неверный код
    assert.equal((await openLink(s.app, "nope")).statusCode, 403);

    // вход записан в журнал от имени человека
    const audit = listAudit(s.db, { actor: `user:${s.anya}`, limit: 50 }).items;
    assert.ok(audit.some((e) => e.action === "user.login"));
  } finally {
    await s.app.close();
  }
});

test("бот: неизвестному и отключённому — «попросите владельца добавить вас», ссылки нет; не личка и не /login — мимо", async () => {
  const s = setup();
  try {
    await s.hook.onRoomUpdate(dm(5555, "/login"));
    assert.equal(s.sent.at(-1)!.text, LOGIN_UNKNOWN);
    assert.match(LOGIN_UNKNOWN, /попросите владельца добавить вас/);
    patchUser(s.db, s.borya, { disabled: true });
    await s.hook.onRoomUpdate(dm(1002, "/login"));
    assert.equal(s.sent.at(-1)!.text, LOGIN_UNKNOWN);
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM user_login_codes WHERE user_id = ?").get(s.borya) as { n: number }).n, 0);
    const n = s.sent.length;
    // /login в группе и прочий текст в личке — обработчику чатов проекта, бот не отвечает ссылкой
    await s.hook.onRoomUpdate({ update_id: 2, message: { message_id: 2, chat: { id: -100, type: "supergroup" }, from: { id: 1001 }, text: "/login" } });
    await s.hook.onRoomUpdate(dm(1001, "привет"));
    assert.equal(s.sent.length, n);
    // ссылка отключённого (выдана до отключения) не работает
    patchUser(s.db, s.borya, { disabled: false });
    const code = await botLink(s, 1002);
    patchUser(s.db, s.borya, { disabled: true });
    assert.equal((await openLink(s.app, code)).statusCode, 403);
  } finally {
    await s.app.close();
  }
});

test("права: участник пишет в чат, оставляет заметку и закрывает свою задачу; слить, исполнители, настройки — 403; чужой — 404", async () => {
  const s = setup();
  try {
    const anya = as(s, await login(s, 1001));
    const msg = await anya("POST", `/api/projects/${s.pa}/room/messages`, { text: "не работает вход" });
    assert.equal(msg.status, 201, JSON.stringify(msg.body));
    const m = msg.body as { author: string; author_name?: string; author_role: string };
    assert.equal(m.author, `user:${s.anya}`);
    assert.equal(m.author_name, "Аня");
    assert.equal(m.author_role, "tester");
    // лента отдаёт имя
    const feed = await anya("GET", `/api/projects/${s.pa}/room/messages`);
    assert.equal((feed.body as { messages: { author_name?: string }[] }).messages.at(-1)!.author_name, "Аня");

    const task = await owner(s)("POST", `/api/projects/${s.pa}/tasks`, {
      id: "SPR-1-SERVER-X",
      title: "проверить на телефоне",
      area: "server",
      priority: "P2",
      scope: ["app/x.ts"],
    });
    assert.equal(task.status, 201, JSON.stringify(task.body));
    // подпись заметки — сам человек, подделать «owner» нельзя
    const note = await anya("POST", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X/note`, { who: "owner", text: "проверила" });
    assert.equal(note.status, 200, JSON.stringify(note.body));
    const detail = await anya("GET", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X`);
    const ev = (detail.body as { events: { who: string; who_name?: string; text: string }[] }).events.find((e) => e.text === "проверила");
    assert.equal(ev?.who, `user:${s.anya}`);
    assert.equal(ev?.who_name, "Аня");

    // задача для человека (SPR-46-SERVER-HUMAN_TASKS): владелец назначает, человек берёт и закрывает своей подписью
    const assign = await owner(s)("POST", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X/assign`, { user_id: s.anya });
    assert.equal(assign.status, 200, JSON.stringify(assign.body));
    const take = await anya("POST", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X/take-human`, {});
    assert.equal(take.status, 200, JSON.stringify(take.body));
    const done = await anya("POST", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X/done-human`, { comment: "готово" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const closed = await anya("GET", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X`);
    assert.equal((closed.body as { status: string }).status, "done");
    // в журнале действий — имя
    const audit = await owner(s)("GET", `/api/audit?actor=user:${s.anya}`);
    const items = (audit.body as { items: { actor: string; actor_name?: string; action: string }[] }).items;
    assert.ok(items.length > 0);
    assert.ok(items.every((e) => e.actor_name === "Аня"));

    for (const [method, url, body] of [
      ["POST", `/api/projects/${s.pa}/merge`, {}],
      ["POST", `/api/projects/${s.pa}/runners`, {}],
      ["POST", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X/approve`, {}],
      ["PATCH", `/api/projects/${s.pa}`, { name: "x" }],
      ["PUT", `/api/projects/${s.pa}/members`, { members: [] }],
      ["GET", `/api/users`, undefined],
      ["GET", `/api/users/${s.anya}/sessions`, undefined],
      ["GET", `/api/mcp-keys`, undefined],
      ["GET", `/api/backup`, undefined],
      ["GET", `/api/engines`, undefined],
      ["GET", `/api/dashboard`, undefined],
      ["POST", `/api/projects/${s.pa}/room/topics/1/move`, { to: "closed" }],
    ] as const) {
      const r = await anya(method, url, body);
      assert.equal(r.status, 403, `${method} ${url}: ${JSON.stringify(r.body)}`);
    }
    // чужой проект — 404, как будто его нет
    for (const url of [`/api/projects/${s.pb}`, `/api/projects/${s.pb}/tasks`, `/api/projects/${s.pb}/room/messages`, `/api/projects/999/tasks`]) {
      const r = await anya("GET", url);
      assert.equal(r.status, 404, url);
    }
    assert.equal((await anya("POST", `/api/projects/${s.pb}/room/messages`, { text: "x" })).status, 404);

    // наблюдатель читает, но не пишет
    const borya = as(s, await login(s, 1002));
    assert.equal((await borya("GET", `/api/projects/${s.pa}/room/messages`)).status, 200);
    assert.equal((await borya("POST", `/api/projects/${s.pa}/room/messages`, { text: "я тоже" })).status, 403);
    assert.equal((await borya("POST", `/api/projects/${s.pa}/tasks/SPR-1-SERVER-X/note`, { who: "x", text: "y" })).status, 403);

    // кука не со своей страницы (чужой Origin) — 403
    const bad = await anya("GET", "/api/projects", undefined, { origin: "https://evil.example" });
    assert.equal(bad.status, 403);
    // кука человека не открывает MCP
    const mcp = await s.app.inject({ method: "POST", url: "/mcp", headers: { host: HOST, cookie: `${USER_COOKIE}=x` }, payload: {} });
    assert.equal(mcp.statusCode, 401);
  } finally {
    await s.app.close();
  }
});

test("список прав: каждый маршрут /api, которого нет в списке «разрешено человеку», участнику недоступен (403)", async () => {
  const s = setup();
  try {
    const anya = as(s, await login(s, 1001));
    await s.app.ready();
    const routes = registeredRoutes(s.app).filter((r) => r.method !== "HEAD" && r.url.startsWith("/api/") && r.url !== "/api/events");
    assert.ok(routes.length > 150, String(routes.length));
    let allowed = 0;
    for (const r of routes) {
      if (userRoute(r.method, r.url)) {
        allowed++;
        continue;
      }
      // параметры пути — свой проект и любые значения: отказ должен прийти до обработчика
      const url = r.url.replace(/:pid\b/g, String(s.pa)).replace(/:[a-z_]+/gi, (p) => (p === ":id" && r.url === "/api/projects/:id" ? String(s.pa) : "7"));
      const res = await anya(r.method as "GET", url, ["POST", "PUT", "PATCH"].includes(r.method) ? {} : undefined);
      assert.equal(res.status, 403, `${r.method} ${r.url} → ${res.status} ${JSON.stringify(res.body)}`);
    }
    assert.ok(allowed > 10, String(allowed));
    // в списке нет лишнего: запись без проекта — только чтение, выход и «кто я»; остальное — GET или запись участника
    for (const r of USER_ROUTES) assert.ok(r.method === "GET" || r.need === "member" || r.global, `${r.method} ${r.url}`);
    assert.equal(userRoute("DELETE", "/api/projects/:id"), undefined);
  } finally {
    await s.app.close();
  }
});

test("сессии: в базе только хеш; выход, «выйти везде», отзыв одной, отключение — и кука больше не пускает", async () => {
  const s = setup();
  try {
    const secret = await login(s, 1001);
    const rows = s.db.prepare("SELECT * FROM user_sessions").all() as Record<string, unknown>[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.token_hash, secretHash(secret));
    assert.ok(!JSON.stringify(rows).includes(secret));
    assert.ok(!JSON.stringify(s.db.prepare("SELECT * FROM user_login_codes").all()).includes(secret));

    // кто я
    const me = await as(s, secret)("GET", "/api/me");
    assert.equal(me.status, 200);
    assert.deepEqual((me.body as { projects: unknown[] }).projects, [{ id: s.pa, name: "alpha", role: "member" }]);

    // выход
    const out = await as(s, secret)("POST", "/api/logout");
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { revoked: true });
    assert.match(String(out.headers["set-cookie"]), /Max-Age=0/);
    assert.equal((await as(s, secret)("GET", "/api/projects")).status, 401);

    // «выйти везде» — владелец
    const a = await login(s, 1001);
    const b = await login(s, 1001);
    const list = await owner(s)("GET", `/api/users/${s.anya}/sessions`);
    assert.equal(list.status, 200);
    const items = (list.body as { items: { id: number; user_agent: string }[] }).items;
    assert.equal(items.length, 2);
    assert.equal(items[0]!.user_agent, "Firefox");
    assert.ok(!JSON.stringify(list.body).includes(a));
    const one = await owner(s)("DELETE", `/api/users/${s.anya}/sessions/${items[0]!.id}`);
    assert.equal(one.status, 200);
    assert.equal((await as(s, b)("GET", "/api/projects")).status, 401);
    assert.equal((await as(s, a)("GET", "/api/projects")).status, 200);
    assert.equal((await owner(s)("DELETE", `/api/users/${s.anya}/sessions/${items[0]!.id}`)).status, 404);
    const all = await owner(s)("DELETE", `/api/users/${s.anya}/sessions`);
    assert.deepEqual(all.body, { revoked: 1 });
    assert.equal((await as(s, a)("GET", "/api/projects")).status, 401);

    // отключение владельцем — сессии отзываются сразу, включение их не возвращает
    const c = await login(s, 1001);
    assert.equal((await owner(s)("PATCH", `/api/users/${s.anya}`, { disabled: true })).status, 200);
    assert.equal((await as(s, c)("GET", "/api/projects")).status, 401);
    await owner(s)("PATCH", `/api/users/${s.anya}`, { disabled: false });
    assert.equal((await as(s, c)("GET", "/api/projects")).status, 401);

    // сессии людей — только владелец: человек и выдуманная кука — нет
    const d = await login(s, 1003);
    assert.equal((await as(s, d)("DELETE", `/api/users/${s.anya}/sessions`)).status, 403);
    assert.equal((await as(s, "forged")("GET", "/api/projects")).status, 401);
  } finally {
    await s.app.close();
  }
});

test("сессия: срок 30 дней от последнего использования, использование продлевает", async () => {
  const s = setup();
  try {
    const secret = await login(s, 1001);
    const day = 24 * 3600 * 1000;
    const stamp = (ms: number) => {
      const d = new Date(ms);
      const p = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    // 29 дней без входа — ещё действует, и срок продлён (кука выдана заново)
    s.db.prepare("UPDATE user_sessions SET last_seen = ?, created = ?").run(stamp(Date.now() - 29 * day), stamp(Date.now() - 60 * day));
    const ok = await as(s, secret)("GET", "/api/projects");
    assert.equal(ok.status, 200);
    assert.match(String(ok.headers["set-cookie"]), new RegExp(`${USER_COOKIE}=`));
    // 31 день — истекла
    s.db.prepare("UPDATE user_sessions SET last_seen = ?").run(stamp(Date.now() - 31 * day));
    assert.equal((await as(s, secret)("GET", "/api/projects")).status, 401);
  } finally {
    await s.app.close();
  }
});

test("события: человек получает только события своих проектов и без данных машины", async () => {
  const s = setup();
  try {
    const secret = await login(s, 1001);
    await s.app.ready();
    const ws = await s.app.injectWS("/api/events", { headers: { host: HOST, origin: SITE, cookie: `${USER_COOKIE}=${secret}` } });
    const got: { type: string; project_id?: number }[] = [];
    ws.on("message", (raw: Buffer) => got.push(JSON.parse(raw.toString()) as { type: string; project_id?: number }));
    const typing = (project_id: number) => ({ type: "room.typing" as const, project_id, room_id: 1, topic_num: null, writing: ["agent:1"] });
    s.bus.emit(typing(s.pb));
    s.bus.emit({ type: "runner.state", project_id: s.pa, name: "dev-1", task_id: null, alive: true, idle: true });
    s.bus.emit({ type: "kb.changed", project_id: s.pb, page_id: null });
    s.bus.emit(typing(s.pa));
    for (let i = 0; i < 50 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      got.map((e) => [e.type, e.project_id]),
      [["room.typing", s.pa]],
    );
    ws.terminate();

    // отозванная сессия — закрытие 4401 (настоящий сокет: у injectWS закрытие сервером ждёт 30 с)
    await as(s, secret)("POST", "/api/logout");
    const url = await s.app.listen({ host: "127.0.0.1", port: 0 });
    const Ctor = WebSocket as unknown as new (u: string, init: { headers: Record<string, string> }) => WebSocket;
    const ws2 = new Ctor(url.replace("http", "ws") + "/api/events", { headers: { cookie: `${USER_COOKIE}=${secret}` } });
    const code = await new Promise<number>((resolve) => (ws2.onclose = (e) => resolve(e.code)));
    assert.equal(code, 4401);
  } finally {
    await s.app.close();
  }
});
