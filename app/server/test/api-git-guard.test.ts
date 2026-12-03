import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerAuditHooks } from "../src/api/audit.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerGitGuard } from "../src/api/git-guard.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertPairSession } from "../src/db/pair.ts";
import { insertProject } from "../src/db/projects.ts";
import { getSetting } from "../src/db/settings.ts";
import { createUser } from "../src/db/users.ts";
import { git, gitOk, gitPreflight } from "../src/git/exec.ts";
import { guardKey } from "../src/git/guard.ts";
import { SESSION_COOKIE } from "../src/token.ts";

// GET /api/projects/:pid/git-guard и POST …/accept (SPR-62-SERVER-GIT_HARDEN): только владелец с машины;
// подключение сервиса ставит сторож для git, закрытие — снимает.

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;

async function repoIn(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agg-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "remote.origin.url", "https://me:s3cret@example.com/r.git"]);
  return repo;
}

test("владелец: GET до первой проверки — доверенного нет; accept запоминает; новый ключ виден в added; сторож git действует до close", async (t) => {
  const repo = await repoIn(t);
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  let closed = false;
  t.after(async () => {
    if (!closed) await app.close();
  });
  await app.ready();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo, check: "true" }), "2026-12-03 10:00").id;
  const owner = (method: "GET" | "POST", url: string) => app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` } });

  let r = await owner("GET", `/api/projects/${pid}/git-guard`);
  assert.equal(r.statusCode, 200, r.body);
  let v = r.json();
  assert.equal(v.trusted, null);
  assert.deepEqual(v.current.map((e: { key: string; value: string }) => [e.key, e.value]), [["remote.origin.url", "https://***@example.com/r.git"]]);
  assert.doesNotMatch(r.body, /s3cret|me:/);
  assert.equal(v.trusted_auto, false);

  r = await owner("POST", `/api/projects/${pid}/git-guard/accept`);
  assert.equal(r.statusCode, 200, r.body);
  v = r.json();
  assert.equal(v.trusted.length, 1);
  assert.equal(v.trusted_auto, false);
  assert.deepEqual(v.added, []);
  assert.ok(getSetting(db, guardKey(pid)));

  // сторож подключён к git сервиса: новый ключ останавливает push
  await gitOk(repo, ["config", "alias.x", "!true"]);
  const push = await git(repo, ["push", "-q", "origin", "main"]);
  assert.equal(push.code, 128);
  assert.match(push.stderr, new RegExp(`появилось alias\\.x = !true .*POST /api/projects/${pid}/git-guard/accept`));
  v = (await owner("GET", `/api/projects/${pid}/git-guard`)).json();
  assert.deepEqual(v.added.map((e: { key: string }) => e.key), ["alias.x"]);
  await owner("POST", `/api/projects/${pid}/git-guard/accept`);
  assert.equal(await gitPreflight(repo), null);

  assert.equal((await owner("GET", "/api/projects/999/git-guard")).statusCode, 404);
  assert.equal((await owner("POST", "/api/projects/abc/git-guard/accept")).statusCode, 404);

  await gitOk(repo, ["config", "alias.y", "!true"]);
  await app.close();
  closed = true;
  // сервис закрыт — сторож снят
  assert.equal(await gitPreflight(repo), null);
});

test("настройку не прочитать (порченый .git/config) — 409 с текстом git на GET и accept, доверенный набор не тронут", async (t) => {
  const repo = await repoIn(t);
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  registerGitGuard(app, { db });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo, check: "true" }), "2026-12-03 10:00").id;
  fs.appendFileSync(path.join(repo, ".git", "config"), "[broken\n");
  for (const method of ["GET", "POST"] as const) {
    const url = method === "GET" ? `/api/projects/${pid}/git-guard` : `/api/projects/${pid}/git-guard/accept`;
    const r = await app.inject({ method, url });
    assert.equal(r.statusCode, 409, `${method}: ${r.body}`);
    assert.match(r.body, /настройку репозитория прочитать не удалось/);
  }
  assert.equal(getSetting(db, guardKey(pid)), undefined);
});

test("телефон, человек со своим входом и ключ MCP — 403 на GET и accept, доверенный набор не записан", async (t) => {
  const repo = await repoIn(t);
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  t.after(() => app.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo, check: "true" }), "2026-12-03 10:00").id;
  const secret = "phone-secret-token";
  insertPairSession(db, secret, nowSecond(new Date()), "PhoneTest");
  const anya = createUser(db, { name: "Аня", time: "2026-12-03 10:00:00" });
  const { code } = issueLoginCode(db, anya.id, Date.now());
  const login = await app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Test" } });
  assert.equal(login.statusCode, 302, login.body);
  const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(login.headers["set-cookie"]));
  assert.ok(m);
  const cookies = { phone: `${SESSION_COOKIE}=${secret}`, user: `${USER_COOKIE}=${m[1]}` };
  for (const [who, cookie] of Object.entries(cookies)) {
    for (const [method, url] of [["GET", `/api/projects/${pid}/git-guard`], ["POST", `/api/projects/${pid}/git-guard/accept`]] as const) {
      const r = await app.inject({ method, url, headers: { host: HOST, origin: SITE, cookie } });
      assert.equal(r.statusCode, 403, `${who} ${method}: ${r.body}`);
    }
  }
  assert.equal(getSetting(db, guardKey(pid)), undefined);
});

test("ключ MCP (запрос через mcpApp) — 403; владелец тем же приложением — 200", async (t) => {
  const repo = await repoIn(t);
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  const audit = registerAuditHooks(app, { db, token: TOKEN, bus: new EventBus() });
  registerGitGuard(app, { db });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo, check: "true" }), "2026-12-03 10:00").id;
  const send = (via: FastifyInstance, opts: InjectOptions) =>
    new Promise<LightMyRequestResponse>((resolve, reject) => {
      via.inject(opts, (err, r) => (err || !r ? reject(err ?? new Error("нет ответа")) : resolve(r)));
    });
  const mcp = audit.mcpApp(app);
  assert.equal((await send(mcp, { method: "GET", url: `/api/projects/${pid}/git-guard` })).statusCode, 403);
  assert.equal((await send(mcp, { method: "POST", url: `/api/projects/${pid}/git-guard/accept` })).statusCode, 403);
  assert.equal(getSetting(db, guardKey(pid)), undefined);
  const r = await send(app, { method: "POST", url: `/api/projects/${pid}/git-guard/accept` });
  assert.equal(r.statusCode, 200, r.body);
});
