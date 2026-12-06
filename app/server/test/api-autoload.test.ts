import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { API_DIR, buildApp, loadApiModules } from "../src/api/app.ts";
import { loadDir } from "../src/api/autoload.ts";
import type { ApiContext } from "../src/api/context.ts";
import { openDb } from "../src/db/index.ts";
import { JOBS_DIR, loadJobs, start } from "../src/main.ts";

const TOKEN = "t".repeat(64);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-autoload-"));

test("loadDir: *.ts по имени файла, только с нужным экспортом; тесты, d.ts и не-ts пропускаются; нет папки — пусто", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "b.ts"), "export function register() { return 'b'; }\n");
  fs.writeFileSync(path.join(dir, "a.ts"), "export function register() { return 'a'; }\n");
  fs.writeFileSync(path.join(dir, "helper.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(dir, "c.test.ts"), "export function register() {}\n");
  fs.writeFileSync(path.join(dir, "d.d.ts"), "export declare function register(): void;\n");
  fs.writeFileSync(path.join(dir, "notes.md"), "# не модуль\n");
  const mods = loadDir<{ register: () => string }>(dir, "register");
  assert.deepEqual(
    mods.map((m) => m.name),
    ["a", "b"],
  );
  assert.equal(mods[0]!.mod.register(), "a");
  // повторный вызов — те же модули (кэш модулей), без ошибок
  assert.deepEqual(
    loadDir(dir, "register").map((m) => m.name),
    ["a", "b"],
  );
  assert.deepEqual(loadDir(path.join(dir, "nope"), "register"), []);
});

test("временный модуль маршрутов в папке подключается без списка импортов", async () => {
  const dir = tmp();
  fs.writeFileSync(
    path.join(dir, "zz-extra.ts"),
    "export function register(app, ctx) { app.get('/api/zz-extra', async () => ({ version: ctx.version })); }\n",
  );
  const mods = loadApiModules(dir);
  assert.deepEqual(
    mods.map((m) => m.name),
    ["zz-extra"],
  );
  const app = Fastify();
  for (const { mod } of mods) mod.register(app, { version: "9.9.9" } as ApiContext);
  const res = await app.inject({ url: "/api/zz-extra" });
  assert.deepEqual(res.json(), { version: "9.9.9" });
  await app.close();
});

test("каждый модуль api/ с маршрутами экспортирует register; вспомогательные — без него", () => {
  const names = loadApiModules(API_DIR).map((m) => m.name);
  for (const helper of ["app", "autoload", "context", "errors", "site"]) assert.ok(!names.includes(helper), helper);
  for (const mod of ["agents", "audit", "events", "health", "orchestra", "tasks"]) assert.ok(names.includes(mod), mod);
  assert.deepEqual(names, [...names].sort());
});

// снимок маршрутов до перевода api/ на автоподключение (SPR-39-SERVER-AUTOLOAD_ROUTES); новые маршруты сюда добавлять не нужно
const ROUTES_BEFORE = `
DELETE /api/notifications/telegram
DELETE /api/orchestras/:id/roles/:key
DELETE /api/projects/:pid/kb/pages/:id
DELETE /api/projects/:pid/tasks/:id/files/:name
DELETE /api/roles/:id
DELETE /mcp
GET /api/agents
GET /api/agents/:id
GET /api/agents/presets
GET /api/audit
GET /api/audit/verify
GET /api/backup
GET /api/checks
GET /api/dashboard
GET /api/dashboard/attention
GET /api/dashboard/feed
GET /api/dashboard/home
GET /api/days
GET /api/days/:date
GET /api/engines
GET /api/events
GET /api/fs/dirs
GET /api/health
GET /api/ideas
GET /api/launch
GET /api/launch/settings
GET /api/limits
GET /api/models
GET /api/models/discover
GET /api/notifications
GET /api/notifications/settings
GET /api/notifications/unread-count
GET /api/orchestras/:id
GET /api/orchestras/:id/messages
GET /api/projects
GET /api/projects/:id
GET /api/projects/:id/orchestras
GET /api/projects/:id/summary
GET /api/projects/:pid/days
GET /api/projects/:pid/days/:date
GET /api/projects/:pid/estimates
GET /api/projects/:pid/graph
GET /api/projects/:pid/kb
GET /api/projects/:pid/kb/fill/estimate
GET /api/projects/:pid/kb/pages/:id
GET /api/projects/:pid/kb/pages/:id/versions
GET /api/projects/:pid/kb/pages/:id/versions/:v
GET /api/projects/:pid/kb/questions
GET /api/projects/:pid/kb/search
GET /api/projects/:pid/kb/trash
GET /api/projects/:pid/orchestras/:id
GET /api/projects/:pid/plans
GET /api/projects/:pid/plans/:id
GET /api/projects/:pid/plans/:id/kb
GET /api/projects/:pid/routing
GET /api/projects/:pid/runners
GET /api/projects/:pid/runners/:name/log
GET /api/projects/:pid/runs
GET /api/projects/:pid/runs/:id/log
GET /api/projects/:pid/tasks
GET /api/projects/:pid/tasks/:id
GET /api/projects/:pid/tasks/:id/diff
GET /api/projects/:pid/tasks/:id/file
GET /api/projects/:pid/tasks/:id/files
GET /api/projects/:pid/tasks/:id/files/:name
GET /api/projects/:pid/tasks/:id/links
GET /api/projects/:pid/tasks/:id/rating
GET /api/projects/overview
GET /api/quota
GET /api/ratings
GET /api/ratings/agents/:id
GET /api/roles
GET /api/routing
GET /api/runners
GET /api/tasks
GET /api/usage
GET /api/usage/complexity
GET /api/usage/reconcile
GET /mcp
PATCH /api/agents/:id
PATCH /api/models/:id
PATCH /api/orchestras/:id
PATCH /api/orchestras/:id/roles/:key
PATCH /api/projects/:id
PATCH /api/projects/:pid/kb/pages/:id
PATCH /api/projects/:pid/plans/:id
PATCH /api/projects/:pid/tasks/:id
PATCH /api/roles/:id
POST /api/agents
POST /api/agents/batch
POST /api/agents/presets/:key
POST /api/agents/presets/install
POST /api/backup/run
POST /api/engines/:name/ping
POST /api/launch
POST /api/launch/stop
POST /api/models
POST /api/notifications/:id/read
POST /api/notifications/read-all
POST /api/notifications/telegram/pair
POST /api/notifications/telegram/test
POST /api/orchestras/:id/messages
POST /api/orchestras/:id/pause
POST /api/orchestras/:id/rebuild
POST /api/orchestras/:id/result
POST /api/orchestras/:id/resume
POST /api/orchestras/:id/roles
POST /api/orchestras/:id/stop
POST /api/orchestras/:id/swarm
POST /api/orchestras/:id/team/approve
POST /api/orchestras/:id/to-orchestra
POST /api/projects
POST /api/projects/:id/import-kit
POST /api/projects/:id/orchestras
POST /api/projects/:pid/kb/draft
POST /api/projects/:pid/kb/fill
POST /api/projects/:pid/kb/pages
POST /api/projects/:pid/kb/pages/:id/restore
POST /api/projects/:pid/kb/pages/:id/versions/:v/revert
POST /api/projects/:pid/kb/proposals/:id/accept
POST /api/projects/:pid/kb/proposals/:id/reject
POST /api/projects/:pid/kb/proposals/accept-all
POST /api/projects/:pid/kb/questions
POST /api/projects/:pid/kb/questions/:id/answer
POST /api/projects/:pid/kb/starter
POST /api/projects/:pid/merge
POST /api/projects/:pid/next
POST /api/projects/:pid/plans
POST /api/projects/:pid/plans/:id/approve
POST /api/projects/:pid/plans/:id/discard
POST /api/projects/:pid/plans/:id/stop
POST /api/projects/:pid/plans/quick-task
POST /api/projects/:pid/reap
POST /api/projects/:pid/review
POST /api/projects/:pid/runners
POST /api/projects/:pid/runners/agent
POST /api/projects/:pid/runners/stop
POST /api/projects/:pid/tasks
POST /api/projects/:pid/tasks/:id/answer
POST /api/projects/:pid/tasks/:id/approve
POST /api/projects/:pid/tasks/:id/archive
POST /api/projects/:pid/tasks/:id/check
POST /api/projects/:pid/tasks/:id/done
POST /api/projects/:pid/tasks/:id/files
POST /api/projects/:pid/tasks/:id/hold
POST /api/projects/:pid/tasks/:id/note
POST /api/projects/:pid/tasks/:id/rating
POST /api/projects/:pid/tasks/:id/reject
POST /api/projects/:pid/tasks/:id/release
POST /api/projects/:pid/tasks/:id/resume
POST /api/projects/:pid/tasks/:id/return
POST /api/projects/:pid/tasks/:id/start
POST /api/projects/:pid/tasks/:id/take
POST /api/projects/:pid/tasks/ready
POST /api/projects/inspect
POST /api/projects/try-check
POST /api/roles
POST /api/routing/estimate
POST /api/runners/stop
POST /api/usage/reconcile
POST /mcp
PUT /api/backup
PUT /api/launch/settings
PUT /api/limits
PUT /api/notifications/settings
PUT /api/notifications/telegram
PUT /api/projects/:pid/routing
PUT /api/routing
`
  .trim()
  .split("\n");

test("после перевода на автоподключение все прежние маршруты на месте", async () => {
  const d = tmp();
  const app = buildApp({
    db: openDb(":memory:"),
    token: TOKEN,
    version: "1",
    plansDir: d,
    filesDir: d,
    logsDir: d,
    backup: { localDir: d, keyFile: path.join(d, "k"), gitDir: d },
    telegram: { tokenFile: path.join(d, "tg") },
  });
  try {
    await app.ready();
    const missing = ROUTES_BEFORE.filter((line) => {
      const [method, url] = line.split(" ") as [string, string];
      return !app.hasRoute({ method: method as "GET", url });
    });
    assert.deepEqual(missing, []);
    assert.equal(app.hasRoute({ method: "GET", url: "/api/no-such-route" }), false);
  } finally {
    await app.close();
  }
});

test("jobs/: backup и reconcile — модули с start; вспомогательный job.ts пропускается", () => {
  const names = loadJobs(JOBS_DIR).map((j) => j.name);
  assert.ok(names.includes("backup"));
  assert.ok(names.includes("reconcile"));
  assert.ok(!names.includes("job"));
});

test("временный фоновый процесс в папке: start с контекстом, stop при закрытии", () => {
  const dir = tmp();
  fs.writeFileSync(
    path.join(dir, "ping.ts"),
    "export const calls = [];\nexport function start(ctx) { calls.push('start:' + ctx.home); return { stop() { calls.push('stop'); } }; }\n",
  );
  const jobs = loadJobs(dir);
  assert.deepEqual(
    jobs.map((j) => j.name),
    ["ping"],
  );
  const h = jobs[0]!.mod.start({ db: openDb(":memory:"), home: "/h", logError: () => {} });
  h.stop();
  assert.deepEqual((jobs[0]!.mod as unknown as { calls: string[] }).calls, ["start:/h", "stop"]);
});

test("start: фоновые процессы — по jobs (true / список имён); по умолчанию не запускаются", async () => {
  const prev = process.env.SHEBERHANA_BACKUP_DIR;
  const copies = (dest: string) => fs.readdirSync(dest).filter((n) => /^sheberhana-\d{4}-\d{2}-\d{2}\.db$/.test(n));
  try {
    const none = tmp();
    process.env.SHEBERHANA_BACKUP_DIR = none;
    {
      const { app } = await start({ home: tmp(), port: 0 });
      await app.close();
    }
    assert.deepEqual(copies(none), []);

    const listed = tmp();
    process.env.SHEBERHANA_BACKUP_DIR = listed;
    {
      const { app } = await start({ home: tmp(), port: 0, jobs: ["backup"] });
      await app.close();
    }
    assert.equal(copies(listed).length, 1);
  } finally {
    if (prev === undefined) delete process.env.SHEBERHANA_BACKUP_DIR;
    else process.env.SHEBERHANA_BACKUP_DIR = prev;
  }
});
