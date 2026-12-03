import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, AuditPageSchema, PhonePairSchema, PhoneSessionListSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { PAIR_CODE_TTL_MS, PAIR_LOCK_MS, createPairing, parseTailscaleName, redactPairUrl } from "../src/api/pair.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { SESSION_COOKIE, SESSION_MAX_AGE_SEC, isTailnetOrigin, phoneAllowed, readCookie } from "../src/token.ts";

const TOKEN = "p".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const HOST = "mac.tail1234.ts.net";
const PHONE = (secret: string) => ({ host: HOST, origin: `https://${HOST}`, cookie: `${SESSION_COOKIE}=${secret}` });

function make(opts: { name?: string | null } = {}) {
  let t = Date.parse("2026-11-30T10:00:00Z");
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "1.0.0",
    phone: { tailscaleName: async () => (opts.name === undefined ? HOST : opts.name), now: () => t },
  });
  return { app, db, advance: (ms: number) => (t += ms) };
}

async function issue(app: ReturnType<typeof make>["app"]) {
  const res = await app.inject({ method: "POST", url: "/api/pair", headers: AUTH });
  assert.equal(res.statusCode, 200, res.body);
  return PhonePairSchema.parse(res.json());
}

async function open(app: ReturnType<typeof make>["app"], code: string) {
  return app.inject({ url: `/pair/${code}`, headers: { host: HOST, "user-agent": "iPhone Safari" } });
}

function secretOf(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const value = readCookie(raw?.split(";")[0], SESSION_COOKIE);
  assert.ok(value, "нет куки сессии");
  return value;
}

test("POST /api/pair: код и адрес tailnet; без токена — 401", async () => {
  const { app } = make();
  const pair = await issue(app);
  assert.equal(pair.url, `https://${HOST}/pair/${pair.code}`);
  assert.equal(pair.hint, null);
  assert.equal(pair.expires, nowSecond(new Date(Date.parse("2026-11-30T10:05:00Z"))));
  const no = await app.inject({ method: "POST", url: "/api/pair" });
  assert.equal(no.statusCode, 401);
  await app.close();
});

test("POST /api/pair без tailscale — адреса нет, подсказка команды serve", async () => {
  const { app } = make({ name: null });
  const pair = await issue(app);
  assert.equal(pair.url, null);
  assert.match(pair.hint ?? "", /tailscale serve --bg 4310/);
  await app.close();
});

test("код открывает сессию один раз: кука Secure/HttpOnly/SameSite=Strict, переход на /, повтор — отказ", async () => {
  const { app } = make();
  const { code } = await issue(app);
  const res = await open(app, code);
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, "/");
  const cookie = String(res.headers["set-cookie"]);
  for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age="]) assert.ok(cookie.includes(part), part);
  const secret = secretOf(res.headers["set-cookie"]);

  const again = await open(app, code);
  assert.equal(again.statusCode, 403);
  assert.equal(again.headers["set-cookie"], undefined);

  // кука пускает в /api с адреса tailnet
  const ok = await app.inject({ url: "/api/projects", headers: PHONE(secret) });
  assert.equal(ok.statusCode, 200);
  const sessions = PhoneSessionListSchema.parse(
    (await app.inject({ url: "/api/pair/sessions", headers: AUTH })).json(),
  );
  assert.equal(sessions.items.length, 1);
  assert.equal(sessions.items[0]!.user_agent, "iPhone Safari");
  assert.ok(sessions.items[0]!.last_seen);
  await app.close();
});

test("HEAD по адресу кода не тратит код (предпросмотр ссылки)", async () => {
  const { app } = make();
  const { code } = await issue(app);
  const head = await app.inject({ method: "HEAD", url: `/pair/${code}`, headers: { host: HOST } });
  // маршрут /pair/:code для HEAD не зарегистрирован: ни перехода, ни куки (ответ — от раздачи сайта)
  assert.notEqual(head.statusCode, 302);
  assert.equal(head.headers["set-cookie"], undefined);
  assert.equal(head.headers.location, undefined);
  assert.equal((await open(app, code)).statusCode, 302);
  await app.close();
});

test("просроченный и чужой код — отказ", async () => {
  const { app, advance } = make();
  const { code } = await issue(app);
  advance(5 * 60 * 1000 + 1);
  const late = await open(app, code);
  assert.equal(late.statusCode, 403);
  assert.equal(late.headers["set-cookie"], undefined);
  const foreign = await open(app, "AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(foreign.statusCode, 403);
  await app.close();
});

test("кука сессии: чужой Origin — 403, неизвестный секрет — 401, телефон не выдаёт коды", async () => {
  const { app } = make();
  const { code } = await issue(app);
  const secret = secretOf((await open(app, code)).headers["set-cookie"]);
  const evil = await app.inject({ url: "/api/projects", headers: { ...PHONE(secret), origin: "https://evil.example" } });
  assert.equal(evil.statusCode, 403);
  ApiErrorSchema.parse(evil.json());
  const fake = await app.inject({ url: "/api/projects", headers: PHONE("x".repeat(43)) });
  assert.equal(fake.statusCode, 401);
  const fromPhone = await app.inject({ method: "POST", url: "/api/pair", headers: PHONE(secret) });
  assert.equal(fromPhone.statusCode, 403);
  // кука телефона не годится для /mcp
  const mcp = await app.inject({ method: "POST", url: "/mcp", headers: PHONE(secret), payload: {} });
  assert.equal(mcp.statusCode, 401);
  await app.close();
});

test("5 неверных кодов подряд — пары выключены на 10 минут, затем снова работают", async () => {
  const { app, advance } = make();
  const { code } = await issue(app);
  for (let i = 1; i <= 4; i++) assert.equal((await open(app, `bad${i}`)).statusCode, 403);
  assert.equal((await open(app, "bad5")).statusCode, 429);
  // и верный код в блокировке не проходит, новый код не выдаётся
  assert.equal((await open(app, code)).statusCode, 429);
  const locked = await app.inject({ method: "POST", url: "/api/pair", headers: AUTH });
  assert.equal(locked.statusCode, 429);
  assert.equal(ApiErrorSchema.parse(locked.json()).error, "locked");
  advance(PAIR_LOCK_MS + 1);
  const fresh = await issue(app);
  assert.equal((await open(app, fresh.code)).statusCode, 302);
  await app.close();
});

test("границы: код живёт ровно 5 минут, блокировка — ровно 10", () => {
  let t = 0;
  const p = createPairing({ now: () => t });
  const a = p.issue()!;
  t = PAIR_CODE_TTL_MS - 1;
  assert.equal(p.redeem(a.code).ok, true);
  const b = p.issue()!;
  t += PAIR_CODE_TTL_MS;
  assert.deepEqual(p.redeem(b.code), { ok: false, reason: "bad" });
  for (let i = 0; i < 4; i++) p.redeem("nope");
  const lockedAt = t;
  assert.equal(p.lockedUntil(), lockedAt + PAIR_LOCK_MS);
  t = lockedAt + PAIR_LOCK_MS - 1;
  assert.equal(p.issue(), null);
  t = lockedAt + PAIR_LOCK_MS;
  assert.ok(p.issue());
});

test("права телефона: чтение и ответы агенту — да; настройки, правка задач, папки машины — 403", async () => {
  const { app } = make();
  const secret = secretOf((await open(app, (await issue(app)).code)).headers["set-cookie"]);
  const as = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string) =>
    app.inject({ method, url, headers: PHONE(secret), payload: method === "GET" ? undefined : {} });
  assert.equal((await as("GET", "/api/dashboard/attention")).statusCode, 200);
  for (const [m, u] of [
    ["PUT", "/api/notifications/settings"],
    ["PUT", "/api/routing"],
    ["POST", "/api/projects"],
    ["PATCH", "/api/projects/1/tasks/SPR-1-X-Y"],
    ["POST", "/api/projects/1/tasks"],
    ["POST", "/api/models"],
    ["PUT", "/api/notifications/telegram"],
    ["GET", "/api/fs/dirs"],
    ["GET", "/api/backup"],
    ["GET", "/api/agents"],
    ["GET", "/api/agents/1"],
    ["GET", "/api/agents/presets"],
    ["GET", "/api/launch/settings"],
    ["GET", "/api/routing"],
    ["GET", "/api/projects/1/routing"],
    ["GET", "/api/notifications/settings"],
    ["GET", "/api/engines"],
    ["GET", "/api/models"],
    ["GET", "/api/roles"],
  ] as const) {
    const r = await as(m, u);
    assert.equal(r.statusCode, 403, `${m} ${u}`);
    assert.equal(ApiErrorSchema.parse(r.json()).error, "forbidden");
  }
  // разрешённая запись проходит хук (дальше — ответ маршрута, не 401/403 хука)
  const answer = await as("POST", "/api/projects/1/tasks/SPR-1-X-Y/answer");
  assert.ok(![401, 403].includes(answer.statusCode), String(answer.statusCode));
  // токен владельца — без ограничений
  assert.notEqual((await app.inject({ url: "/api/backup", headers: AUTH })).statusCode, 403);
  await app.close();
});

test("phoneAllowed и redactPairUrl", () => {
  assert.ok(phoneAllowed("GET", "/api/tasks"));
  assert.ok(phoneAllowed("POST", "/api/projects/sheberhana/tasks/SPR-1-A-B/approve"));
  assert.ok(phoneAllowed("POST", "/api/projects/1/merge"));
  assert.ok(phoneAllowed("POST", "/api/notifications/7/read"));
  assert.ok(!phoneAllowed("POST", "/api/projects/1/tasks/SPR-1-A-B/check"));
  assert.ok(!phoneAllowed("POST", "/api/pair"));
  assert.ok(!phoneAllowed("GET", "/api/fs/dirs"));
  assert.ok(!phoneAllowed("GET", "/api/agents/3"));
  assert.ok(!phoneAllowed("GET", "/api/notifications/settings"));
  assert.ok(!phoneAllowed("GET", "/api/projects/sheberhana/routing"));
  // доска, задачи, внимание, уведомления, БЗ и логи прогонов телефону нужны
  for (const p of [
    "/api/dashboard/attention",
    "/api/notifications",
    "/api/notifications/unread-count",
    "/api/projects/sheberhana",
    "/api/projects/sheberhana/kb/questions",
    "/api/projects/sheberhana/runs/5/log",
    "/api/pair/sessions",
    "/api/push/key",
  ])
    assert.ok(phoneAllowed("GET", p), p);
  assert.equal(redactPairUrl("/pair/SECRETcode"), "/pair/***");
  assert.equal(redactPairUrl("/pair/SECRET?x=1"), "/pair/***?x=1");
  assert.equal(redactPairUrl("/api/pair/sessions"), "/api/pair/sessions");
});

test("кука телефона со своего адреса (127.0.0.1, без Origin) принимается", async () => {
  const { app } = make();
  const secret = secretOf((await open(app, (await issue(app)).code)).headers["set-cookie"]);
  // настоящий сокет: Host проверяется по порту, на котором принят запрос
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const cookie = `${SESSION_COOKIE}=${secret}`;
    const own = await fetch(`${url}/api/projects`, { headers: { cookie } });
    assert.equal(own.status, 200, await own.text());
    const ownOrigin = await fetch(`${url}/api/projects`, { headers: { cookie, origin: url } });
    assert.equal(ownOrigin.status, 200);
    const foreign = await fetch(`${url}/api/projects`, { headers: { cookie, origin: "http://evil.example" } });
    assert.equal(foreign.status, 403);
    // ограничения прав те же, что и через tailnet
    const denied = await fetch(`${url}/api/routing`, { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 403);
  } finally {
    await app.close();
  }
});

test("верный код сбрасывает счётчик ошибок", () => {
  const p = createPairing({ now: () => 0 });
  for (let i = 0; i < 4; i++) assert.deepEqual(p.redeem("nope"), { ok: false, reason: "bad" });
  const issued = p.issue()!;
  assert.equal(p.redeem(issued.code).ok, true);
  for (let i = 0; i < 4; i++) assert.deepEqual(p.redeem("nope"), { ok: false, reason: "bad" });
  assert.equal(p.lockedUntil(), null);
});

test("срок входа проверяет сервер: через 30 дней кука не пускает и вход пропадает из списка", async () => {
  const { app, advance } = make();
  const secret = secretOf((await open(app, (await issue(app)).code)).headers["set-cookie"]);
  advance(SESSION_MAX_AGE_SEC * 1000 - 1000);
  assert.equal((await app.inject({ url: "/api/projects", headers: PHONE(secret) })).statusCode, 200);
  advance(1000);
  assert.equal((await app.inject({ url: "/api/projects", headers: PHONE(secret) })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: "/api/pair/sessions", headers: AUTH })).json(), { items: [] });
  await app.close();
});

test("отзыв всех входов: кука больше не пускает, список пуст, выданные коды сгорают", async () => {
  const { app } = make();
  const secret = secretOf((await open(app, (await issue(app)).code)).headers["set-cookie"]);
  const pending = await issue(app);
  const del = await app.inject({ method: "DELETE", url: "/api/pair/sessions", headers: AUTH });
  assert.deepEqual(del.json(), { revoked: 1 });
  assert.equal((await app.inject({ url: "/api/projects", headers: PHONE(secret) })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: "/api/pair/sessions", headers: AUTH })).json(), { items: [] });
  assert.equal((await open(app, pending.code)).statusCode, 403);
  // повторный отзыв — 0
  assert.deepEqual((await app.inject({ method: "DELETE", url: "/api/pair/sessions", headers: AUTH })).json(), { revoked: 0 });
  await app.close();
});

test("журнал действий: вход и действия с телефона — актор owner@phone", async () => {
  const { app } = make();
  const secret = secretOf((await open(app, (await issue(app)).code)).headers["set-cookie"]);
  const res = await app.inject({ method: "DELETE", url: "/api/pair/sessions", headers: PHONE(secret) });
  assert.equal(res.statusCode, 200);
  const page = AuditPageSchema.parse((await app.inject({ url: "/api/audit?actor=owner@phone", headers: AUTH })).json());
  const actions = page.items.map((e) => `${e.actor} ${e.action}`);
  assert.ok(actions.includes("owner@phone pair.login"), actions.join(", "));
  assert.equal(page.items.filter((e) => e.actor === "owner@phone").length, 2, actions.join(", "));
  const owner = AuditPageSchema.parse((await app.inject({ url: "/api/audit?actor=owner", headers: AUTH })).json());
  assert.ok(owner.items.every((e) => e.actor === "owner"));
  await app.close();
});

test("parseTailscaleName и isTailnetOrigin", () => {
  assert.equal(parseTailscaleName(JSON.stringify({ Self: { DNSName: "Mac.tail1234.ts.net." } })), "mac.tail1234.ts.net");
  assert.equal(parseTailscaleName(JSON.stringify({ Self: { DNSName: "" } })), null);
  assert.equal(parseTailscaleName("{нет"), null);
  assert.equal(parseTailscaleName("{}"), null);
  assert.ok(isTailnetOrigin({ host: HOST }));
  assert.ok(isTailnetOrigin({ host: HOST, origin: `https://${HOST}` }));
  assert.ok(!isTailnetOrigin({ host: HOST, origin: `http://${HOST}` }));
  assert.ok(!isTailnetOrigin({ host: "evil.example" }));
  assert.ok(!isTailnetOrigin({ host: "ts.net" }));
  assert.ok(!isTailnetOrigin({ host: `${HOST}.evil.example` }));
  assert.ok(!isTailnetOrigin({}));
});
