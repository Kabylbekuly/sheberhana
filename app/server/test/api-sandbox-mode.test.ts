import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { buildApp } from "../src/api/app.ts";
import { registerAuditHooks } from "../src/api/audit.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import type { ApiContext } from "../src/api/context.ts";
import { register, registerSandboxMode } from "../src/api/sandbox-mode.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertPairSession } from "../src/db/pair.ts";
import { getSandboxMode, SANDBOX_MODE_KEY, setSandboxMode, setSetting } from "../src/db/settings.ts";
import { createUser } from "../src/db/users.ts";
import { currentSandboxMode, setSandboxModeSource } from "../src/engines/sandbox-strict.ts";
import { runCheck } from "../src/runner/check.ts";
import { SESSION_COOKIE } from "../src/token.ts";

// Режим песочницы (SPR-62): настройка sandbox_mode, GET/PUT /api/sandbox-mode только владельцу, режим для запусков
// читается из базы сервиса при каждом запуске — без перезапуска.

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;

// SHEBERHANA_HOME маршрута — своя временная папка (маршрут берёт её из окружения на каждый запрос); годный файл долгого
// токена Claude в ней: без него PUT strict — 409
const QHOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-sbm-home-")));
process.env.SHEBERHANA_HOME = QHOME;
const CLAUDE_TOKEN = "sk-ant-oat01-ROUTEsecret";
const TOKEN_FILE = path.join(QHOME, "claude-oauth-token");
function putToken(mode = 0o600): void {
  fs.writeFileSync(TOKEN_FILE, CLAUDE_TOKEN);
  fs.chmodSync(TOKEN_FILE, mode);
}
putToken();
process.on("exit", () => fs.rmSync(QHOME, { recursive: true, force: true }));

function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  const owner = async (method: "GET" | "PUT", payload?: unknown) => {
    const r = await app.inject({ method, url: "/api/sandbox-mode", headers: { authorization: `Bearer ${TOKEN}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: r.body ? (JSON.parse(r.body) as unknown) : undefined };
  };
  return { db, app, owner };
}

test("settings: sandbox_mode без записи — legacy, неверное значение в базе — ошибка (не откат к legacy), set проверяет значение", () => {
  const db = openDb(":memory:");
  try {
    assert.equal(getSandboxMode(db), "legacy");
    assert.equal(setSandboxMode(db, "strict"), "strict");
    assert.equal(getSandboxMode(db), "strict");
    assert.throws(() => setSandboxMode(db, "off" as "strict"));
    assert.equal(getSandboxMode(db), "strict");
    setSetting(db, SANDBOX_MODE_KEY, "STRICT");
    assert.throws(() => getSandboxMode(db), /неверное значение настройки sandbox_mode: "STRICT"/);
    setSetting(db, SANDBOX_MODE_KEY, "");
    assert.throws(() => getSandboxMode(db), /неверное значение/);
  } finally {
    db.close();
  }
});

test("порченая настройка у работающего сервиса: проверка отказывает с ошибкой в журнале, а не идёт на legacy", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  await s.app.ready();
  setSetting(s.db, SANDBOX_MODE_KEY, "strikt");
  const errors: string[] = [];
  t.mock.method(console, "error", (m: string) => errors.push(m));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-sbm-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, "ran");
  const exec = path.join(root, "fake-sandbox-exec");
  fs.writeFileSync(exec, `#!/bin/sh\n[ "$2" = "(version 1)(allow default)" ] || : > ${JSON.stringify(marker)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  const r = await runCheck(root, "true", { home: path.join(root, "h"), sandboxExec: exec, sandboxInside: false, allowUnsandboxed: false });
  assert.equal(r.ok, false);
  assert.match(r.output, /отказ запуска: режим песочницы \(sandbox_mode\) не прочитан — неверное значение настройки/);
  assert.ok(!fs.existsSync(marker), "команда проверки не запускалась");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /sandbox_mode/);
});

test("GET/PUT /api/sandbox-mode: владелец читает и меняет; неверное тело — 400 без записи; режим запусков — сразу, без перезапуска", async (t) => {
  // внешний источник до сервиса: после закрытия сервиса его снятие должно вернуть именно этот источник
  t.after(setSandboxModeSource(() => "strict"));
  assert.equal(currentSandboxMode(), "strict");
  const s = setup();
  try {
    await s.app.ready();
    const tok = { ok: true, set_at: nowSecond(fs.statSync(TOKEN_FILE).mtime) };
    assert.deepEqual(await s.owner("GET"), { status: 200, body: { mode: "legacy", claude_token: tok } });
    assert.equal(currentSandboxMode(), "legacy");
    assert.deepEqual(await s.owner("PUT", { mode: "strict" }), { status: 200, body: { mode: "strict" } });
    assert.deepEqual(await s.owner("GET"), { status: 200, body: { mode: "strict", claude_token: tok } });
    assert.equal(getSandboxMode(s.db), "strict");
    // следующий запуск видит новый режим: источник режима — настройка из базы этого сервиса
    assert.equal(currentSandboxMode(), "strict");

    // проверка, запущенная после PUT, идёт со строгим профилем (поддельный sandbox-exec пишет профиль в файл)
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-sbm-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const out = path.join(root, "argv");
    const exec = path.join(root, "fake-sandbox-exec");
    fs.writeFileSync(exec, `#!/bin/sh\n[ "$2" = "(version 1)(allow default)" ] || printf '%s' "$2" > ${JSON.stringify(out)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
    const opts = { home: path.join(root, "h"), sandboxExec: exec, sandboxInside: false, allowUnsandboxed: false };
    assert.equal((await runCheck(root, "true", opts)).ok, true);
    assert.ok(fs.readFileSync(out, "utf8").includes("(deny file-write*)\n"), "strict");
    await s.owner("PUT", { mode: "legacy" });
    assert.equal((await runCheck(root, "true", opts)).ok, true);
    assert.ok(!fs.readFileSync(out, "utf8").includes("(deny file-write*)\n"), "legacy");

    for (const bad of [{ mode: "off" }, {}, { mode: "strict", extra: 1 }, { mode: null }, ["strict"]]) {
      const r = await s.owner("PUT", bad);
      assert.equal(r.status, 400, `${JSON.stringify(bad)} → ${JSON.stringify(r.body)}`);
    }
    assert.equal(getSandboxMode(s.db), "legacy");
  } finally {
    await s.app.close();
  }
  // сервис закрыт — его источник снят (иначе чтение закрытой базы дало бы отказ), действует прежний внешний: strict
  assert.equal(currentSandboxMode(), "strict");
});

test("PUT strict без годного файла токена — 409 с причиной, режим не меняется; GET — claude_token с причиной, сам токен нигде", async (t) => {
  t.after(() => putToken());
  const s = setup();
  try {
    await s.app.ready();
    for (const [name, prep, reason] of [
      ["нет файла", () => fs.rmSync(TOKEN_FILE, { force: true }), /нет файла токена/],
      ["права 0644", () => putToken(0o644), /права файла токена шире 0600/],
      ["пустой", () => { fs.writeFileSync(TOKEN_FILE, "\n"); fs.chmodSync(TOKEN_FILE, 0o600); }, /пуст/],
    ] as const) {
      prep();
      const put = await s.owner("PUT", { mode: "strict" });
      assert.equal(put.status, 409, name);
      assert.match(JSON.stringify(put.body), /строгий режим не включён: нет годного долгого токена Claude/, name);
      assert.match(JSON.stringify(put.body), reason, name);
      assert.equal(getSandboxMode(s.db), "legacy", name);
      const get = await s.owner("GET");
      // токен не в теле ни одного ответа, даже когда файл с настоящим токеном негоден (права 0644)
      for (const r of [put, get]) assert.ok(!JSON.stringify(r.body).includes(CLAUDE_TOKEN), `${name}: ${JSON.stringify(r.body)}`);
      const body = get.body as { mode: string; claude_token: { ok: boolean; reason?: string; set_at?: string } };
      assert.equal(body.mode, "legacy");
      assert.equal(body.claude_token.ok, false, name);
      assert.match(body.claude_token.reason ?? "", reason, name);
      assert.equal(body.claude_token.set_at, undefined);
    }
    // legacy без токена — можно (выключить строгий режим всегда можно)
    assert.equal((await s.owner("PUT", { mode: "legacy" })).status, 200);
    putToken();
    const put = await s.app.inject({ method: "PUT", url: "/api/sandbox-mode", headers: { authorization: `Bearer ${TOKEN}` }, payload: { mode: "strict" } });
    assert.equal(put.statusCode, 200);
    const get = await s.app.inject({ method: "GET", url: "/api/sandbox-mode", headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal((get.json() as { claude_token: { ok: boolean } }).claude_token.ok, true);
    for (const r of [put, get]) assert.ok(!r.body.includes(CLAUDE_TOKEN), r.body);
  } finally {
    await s.app.close();
  }
});

test("register(): подключает источник режима из базы сервиса — PUT strict виден запускам; после close источник снят, действует умолчание", async () => {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  registerAuditHooks(app, { db, token: TOKEN, bus: new EventBus() });
  register(app, { db } as unknown as ApiContext);
  let closed = false;
  try {
    assert.equal(currentSandboxMode(), "legacy");
    const r = await app.inject({ method: "PUT", url: "/api/sandbox-mode", payload: { mode: "strict" } });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(currentSandboxMode(), "strict");
    await app.close();
    closed = true;
    // база открыта и в ней strict: legacy здесь значит, что источник register() действительно снят
    assert.equal(getSandboxMode(db), "strict");
    assert.equal(currentSandboxMode(), "legacy");
  } finally {
    if (!closed) await app.close();
    db.close();
  }
});

test("GET/PUT /api/sandbox-mode: телефон (кука пары) и человек со своим входом — 403, режим не меняется", async () => {
  const s = setup();
  try {
    const secret = "phone-secret-token";
    insertPairSession(s.db, secret, nowSecond(new Date()), "PhoneTest");
    const anya = createUser(s.db, { name: "Аня", time: "2026-12-03 10:00:00" });
    const { code } = issueLoginCode(s.db, anya.id, Date.now());
    const login = await s.app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Test" } });
    assert.equal(login.statusCode, 302, login.body);
    const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(login.headers["set-cookie"]));
    assert.ok(m);
    const cookies = { phone: `${SESSION_COOKIE}=${secret}`, user: `${USER_COOKIE}=${m[1]}` };
    for (const [who, cookie] of Object.entries(cookies)) {
      for (const method of ["GET", "PUT"] as const) {
        const r = await s.app.inject({
          method,
          url: "/api/sandbox-mode",
          headers: { host: HOST, origin: SITE, cookie },
          ...(method === "PUT" ? { payload: { mode: "strict" } } : {}),
        });
        assert.equal(r.statusCode, 403, `${who} ${method}: ${r.body}`);
      }
    }
    assert.equal(getSandboxMode(s.db), "legacy");
  } finally {
    await s.app.close();
  }
});

test("GET/PUT /api/sandbox-mode: ключ MCP (запрос через mcpApp) — 403; владелец тем же приложением — 200", async () => {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  const audit = registerAuditHooks(app, { db, token: TOKEN, bus: new EventBus() });
  registerSandboxMode(app, { db });
  try {
    // inject с обратным вызовом, как в mcp/http.ts: иначе метка MCP (AsyncLocalStorage) теряется
    const send = (via: FastifyInstance, opts: InjectOptions) =>
      new Promise<LightMyRequestResponse>((resolve, reject) => {
        via.inject(opts, (err, r) => (err || !r ? reject(err ?? new Error("нет ответа")) : resolve(r)));
      });
    const mcp = audit.mcpApp(app);
    assert.equal((await send(mcp, { method: "GET", url: "/api/sandbox-mode" })).statusCode, 403);
    assert.equal((await send(mcp, { method: "PUT", url: "/api/sandbox-mode", payload: { mode: "strict" } })).statusCode, 403);
    assert.equal(getSandboxMode(db), "legacy");
    const r = await send(app, { method: "GET", url: "/api/sandbox-mode" });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { mode: "legacy", claude_token: { ok: true, set_at: nowSecond(fs.statSync(TOKEN_FILE).mtime) } });
    assert.ok(!r.body.includes(CLAUDE_TOKEN));
  } finally {
    await app.close();
    db.close();
  }
});
