import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { PhonePairSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerAuditHooks } from "../src/api/audit.ts";
import {
  createOwnerLinks,
  OWNER_LINK_MAX,
  OWNER_LINK_PREFIX,
  OWNER_LINK_TTL_MS,
  ownerLoginCookie,
  registerOwnerLogin,
} from "../src/api/owner-login.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { createMcpKey } from "../src/db/mcp-keys.ts";
import { createUser } from "../src/db/users.ts";
import { SESSION_COOKIE, TOKEN_COOKIE, readCookie, tokenCookie } from "../src/token.ts";

// Вход владельца по одноразовой ссылке из `sheberhana open` (SPR-62-SERVER-OWNER_LOGIN_LINK).
// Ссылка проверяет Host по порту принявшего сокета, поэтому сервис слушает настоящий порт.

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const TAILNET = "mac.tail1234.ts.net";

function makeDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-owner-dist-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=root></div>");
  return dir;
}

async function serve(t: { after: (fn: () => Promise<void> | void) => void }, opts: { lines?: string[] } = {}) {
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    webDist: makeDist(),
    phone: { tailscaleName: async () => TAILNET },
    ...(opts.lines ? { logger: { level: "info", stream: { write: (l: string) => void opts.lines!.push(l) } } } : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  t.after(() => app.close());
  return { app, db, port, own: `127.0.0.1:${port}` };
}

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function req(port: number, urlPath: string, headers: Record<string, string> = {}, method = "GET"): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, path: urlPath, method, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    r.on("error", reject);
    r.end();
  });
}

async function issue(port: number): Promise<string> {
  const res = await req(port, "/api/owner-login", AUTH, "POST");
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body) as { path: string; expires: string };
  assert.ok(body.path.startsWith(OWNER_LINK_PREFIX), body.path);
  assert.match(body.expires, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  return body.path;
}

const cookieOf = (res: Res): string | undefined => {
  const raw = res.headers["set-cookie"];
  return Array.isArray(raw) ? raw.join("\n") : raw;
};

test("POST /api/owner-login по заголовку токена — путь ссылки с кодом из 32 байт; ответ no-store", async (t) => {
  const { port } = await serve(t);
  const res = await req(port, "/api/owner-login", AUTH, "POST");
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const { path: p } = JSON.parse(res.body) as { path: string };
  const code = p.slice(OWNER_LINK_PREFIX.length);
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(code, "base64url").length, 32);
  // каждая ссылка — свой код
  assert.notEqual(await issue(port), p);
});

test("POST /api/owner-login: кука владельца, телефон, вход человека и ключ MCP ссылку не получают", async (t) => {
  const { app, db, port, own } = await serve(t);

  // кука sheberhana_token со своей страницы: /api пускает, но ссылку не выдаёт — 403
  const byCookie = await req(port, "/api/owner-login", { cookie: `${TOKEN_COOKIE}=${TOKEN}`, origin: `http://${own}` }, "POST");
  assert.equal(byCookie.status, 403, byCookie.body);
  assert.equal(JSON.parse(byCookie.body).error, "forbidden");
  assert.equal((await req(port, "/api/me", { cookie: `${TOKEN_COOKIE}=${TOKEN}` })).status, 200, "кука сама по себе рабочая");

  // телефон по коду пары
  const pair = PhonePairSchema.parse((await app.inject({ method: "POST", url: "/api/pair", headers: AUTH })).json());
  const opened = await app.inject({ url: `/pair/${pair.code}`, headers: { host: TAILNET } });
  const raw = opened.headers["set-cookie"];
  const session = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
  assert.ok(session, "нет куки телефона");
  const phone = { host: TAILNET, origin: `https://${TAILNET}`, cookie: `${SESSION_COOKIE}=${session}` };
  assert.equal((await app.inject({ url: "/api/me", headers: phone })).statusCode, 200, "телефон вошёл");
  const byPhone = await app.inject({ method: "POST", url: "/api/owner-login", headers: phone });
  assert.equal(byPhone.statusCode, 403, byPhone.body);

  // человек со своим входом
  const anya = createUser(db, { name: "Аня", time: "2026-12-03 10:00:00" });
  const { code } = issueLoginCode(db, anya.id, Date.now());
  const login = await app.inject({ url: `/login/${code}`, headers: { host: TAILNET } });
  const secret = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(login.headers["set-cookie"]))?.[1];
  assert.ok(secret, "нет куки человека");
  const user = { host: TAILNET, origin: `https://${TAILNET}`, cookie: `${USER_COOKIE}=${secret}` };
  assert.equal((await app.inject({ url: "/api/me", headers: user })).statusCode, 200, "человек вошёл");
  const byUser = await app.inject({ method: "POST", url: "/api/owner-login", headers: user });
  assert.equal(byUser.statusCode, 403, byUser.body);

  // личный ключ MCP прямо в /api — в полном приложении отказ ещё в общей проверке входа (app.ts) — 401;
  // отказ самого маршрута (403) — тест «ключ MCP … без общего хука» ниже
  const { key } = createMcpKey(db, { name: "чат", level: "write", mode: "auto" });
  const byKey = await req(port, "/api/owner-login", { authorization: `Bearer ${key}` }, "POST");
  assert.equal(byKey.status, 401, byKey.body);
  assert.ok(!byKey.body.includes(OWNER_LINK_PREFIX));

  // без всего — 401
  assert.equal((await req(port, "/api/owner-login", {}, "POST")).status, 401);
});

test("POST /api/owner-login через MCP (inject из mcpApp с токеном владельца) — 403", async (t) => {
  const db = openDb(":memory:");
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  const audit = registerAuditHooks(app, { db, token: TOKEN, bus: new EventBus() });
  t.after(() => audit.dispose());
  registerOwnerLogin(app, { db, token: TOKEN });
  // inject с обратным вызовом — как runTool в mcp/http.ts: запрос уходит сразу, внутри метки MCP
  const viaMcp = await new Promise<Awaited<ReturnType<typeof app.inject>>>((resolve, reject) =>
    audit.mcpApp(app).inject({ method: "POST", url: "/api/owner-login", headers: AUTH }, (err, r) =>
      err || !r ? reject(err ?? new Error("нет ответа")) : resolve(r),
    ),
  );
  assert.equal(viaMcp.statusCode, 403, viaMcp.body);
  // тот же запрос не через MCP — выдаётся: отказ именно из-за MCP
  const direct = await app.inject({ method: "POST", url: "/api/owner-login", headers: AUTH });
  assert.equal(direct.statusCode, 200, direct.body);
});

test("ключ MCP, кука и чужой Bearer прямо на маршрут (без общего хука app.ts) — 403 самого owner-login", async (t) => {
  const db = openDb(":memory:");
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  registerOwnerLogin(app, { db, token: TOKEN });
  const { key } = createMcpKey(db, { name: "чат", level: "write", mode: "auto" });
  for (const headers of [
    { authorization: `Bearer ${key}` },
    { authorization: `Bearer ${"x".repeat(64)}` },
    { cookie: `${TOKEN_COOKIE}=${TOKEN}` },
    {},
  ]) {
    const r = await app.inject({ method: "POST", url: "/api/owner-login", headers });
    assert.equal(r.statusCode, 403, `${JSON.stringify(headers)}: ${r.body}`);
    assert.equal(r.json().error, "forbidden");
  }
  assert.equal((await app.inject({ method: "POST", url: "/api/owner-login", headers: AUTH })).statusCode, 200);
});

test("сбой журнала действий при входе не лишает куки: код погашен, вход состоялся", async (t) => {
  const db = openDb(":memory:");
  const links = createOwnerLinks();
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  registerOwnerLogin(app, { db, token: TOKEN, links });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const { code } = links.issue();
  db.close(); // insertAudit бросит
  const res = await req(port, OWNER_LINK_PREFIX + code);
  assert.equal(res.status, 302, res.body);
  assert.equal(res.headers.location, "/");
  assert.equal(cookieOf(res), tokenCookie(TOKEN));
  assert.equal(cookieOf(await req(port, OWNER_LINK_PREFIX + code)), undefined, "код погашен");
});

test("переход по ссылке со своего адреса — сессионная кука как tokenCookie(), 302 на /; с ней /api/me — 200", async (t) => {
  const { port } = await serve(t);
  const link = await issue(port);
  const res = await req(port, link);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
  const cookie = cookieOf(res)!;
  assert.equal(cookie, tokenCookie(TOKEN));
  assert.equal(cookie, ownerLoginCookie(TOKEN));
  // сессионная: сырой токен не живёт в браузере дольше сессии
  assert.doesNotMatch(cookie, /Max-Age|Expires/i);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.doesNotMatch(cookie, /Secure/);
  const pair = cookie.split(";")[0]!;
  const me = await req(port, "/api/me", { cookie: pair });
  assert.equal(me.status, 200, me.body);
  assert.equal(JSON.parse(me.body).actor.kind, "owner");
  // localhost — тоже свой адрес
  const local = await req(port, await issue(port), { host: `localhost:${port}` });
  assert.ok(cookieOf(local)?.startsWith(`${TOKEN_COOKIE}=${TOKEN};`));
});

test("повторный переход, неверный код, чужой Host и Origin, HEAD — без куки; чужой Host код не тратит", async (t) => {
  const { port } = await serve(t);
  const link = await issue(port);
  const evilHost = await req(port, link, { host: `evil.example:${port}` });
  assert.equal(evilHost.status, 302);
  assert.equal(evilHost.headers.location, "/");
  assert.equal(cookieOf(evilHost), undefined);
  assert.equal(evilHost.headers["cache-control"], "no-store");
  assert.equal(evilHost.headers["referrer-policy"], "no-referrer");
  const evilOrigin = await req(port, link, { origin: "http://evil.example" });
  assert.equal(cookieOf(evilOrigin), undefined);
  const head = await req(port, link, {}, "HEAD");
  assert.equal(cookieOf(head), undefined);

  // код не потрачен ни чужим адресом, ни HEAD — первый честный переход даёт куку
  assert.ok(cookieOf(await req(port, link))?.startsWith(`${TOKEN_COOKIE}=`));
  const again = await req(port, link);
  assert.equal(again.status, 302);
  assert.equal(again.headers.location, "/");
  assert.equal(cookieOf(again), undefined);

  for (const bad of [`${OWNER_LINK_PREFIX}nope`, `${OWNER_LINK_PREFIX}${"A".repeat(43)}`, `${OWNER_LINK_PREFIX}${"x".repeat(99)}`]) {
    const r = await req(port, bad);
    assert.equal(r.status, 302, bad);
    assert.equal(cookieOf(r), undefined, bad);
    assert.equal(r.headers["cache-control"], "no-store");
  }
});

test("через 61 секунду ссылка не действует, за 59 — действует", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T10:00:00Z") });
  const { port } = await serve(t);
  const late = await issue(port);
  const inTime = await issue(port);
  t.mock.timers.tick(59_000);
  assert.ok(cookieOf(await req(port, inTime))?.startsWith(`${TOKEN_COOKIE}=`));
  t.mock.timers.tick(2_000);
  const res = await req(port, late);
  assert.equal(res.status, 302);
  assert.equal(cookieOf(res), undefined);
});

test("createOwnerLinks: в памяти только SHA-256, срок 60 с, одноразовость, не больше пяти — старые вытесняются", () => {
  let now = 1_000_000;
  const links = createOwnerLinks({ now: () => now });
  assert.equal(OWNER_LINK_TTL_MS, 60_000);
  assert.equal(OWNER_LINK_MAX, 5);
  const codes = Array.from({ length: OWNER_LINK_MAX + 1 }, () => links.issue());
  assert.equal(links.size(), OWNER_LINK_MAX);
  assert.equal(codes[0]!.expiresAt, now + 60_000);
  assert.equal(links.redeem(codes[0]!.code), false, "самый старый вытеснен");
  assert.equal(links.redeem(codes[1]!.code), true);
  assert.equal(links.redeem(codes[1]!.code), false, "повтор");
  // ровно на сроке — уже нет
  now += 60_000;
  assert.equal(links.redeem(codes[2]!.code), false);
  // просроченные убираются при выдаче
  links.issue();
  assert.equal(links.size(), 1);
  assert.equal(links.redeem(""), false);
});

test("createOwnerLinks: в хранилище лежит SHA-256 кода, самого кода там нет", () => {
  const store = new Map<string, number>();
  const links = createOwnerLinks({ store });
  const { code, expiresAt } = links.issue();
  const sha = crypto.createHash("sha256").update(code, "utf8").digest("hex");
  assert.deepEqual([...store.entries()], [[sha, expiresAt]]);
  for (const key of store.keys()) assert.ok(!key.includes(code), "сырого кода в ключах нет");
  assert.ok(![...store.values()].some((v) => String(v).includes(code)), "сырого кода в значениях нет");
  // обмен ищет по хешу: верный код гасит запись
  assert.equal(links.redeem(code), true);
  assert.equal(store.size, 0);
  // сам хеш вместо кода не принимается
  const second = links.issue();
  const sha2 = crypto.createHash("sha256").update(second.code, "utf8").digest("hex");
  assert.equal(links.redeem(sha2), false);
});

test("код ссылки не попадает ни в лог сервиса, ни в журнал действий; вход записан в журнал", async (t) => {
  const lines: string[] = [];
  const { db, port } = await serve(t, { lines });
  const link = await issue(port);
  const code = link.slice(OWNER_LINK_PREFIX.length);
  assert.ok(cookieOf(await req(port, link)));
  await req(port, link); // повтор — тоже не в лог
  assert.ok(lines.some((l) => l.includes("/login/***")), "запрос по ссылке в логе есть, но без кода");
  assert.ok(!lines.some((l) => l.includes(code)), "код в логе");
  const rows = db.prepare("SELECT action, target, details FROM audit_log ORDER BY id").all() as Record<string, string>[];
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(code), "код в журнале");
  assert.ok(!text.includes(TOKEN), "токен в журнале");
  const actions = rows.map((r) => r.action);
  assert.ok(actions.includes("owner.login_link"), text);
  assert.ok(actions.includes("owner.login"), text);
});
