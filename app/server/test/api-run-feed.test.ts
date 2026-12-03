import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, RunFeedSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertRun } from "../src/db/runs.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { register, registerRunFeed } from "../src/api/run-feed.ts";
import type { ApiContext, ApiModule } from "../src/api/context.ts";
import { runLogPath } from "../src/runner/worker.ts";

function setup(t: { after: (fn: () => void) => void }, withLogs = true) {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-run-feed-"));
  t.after(() => fs.rmSync(logsDir, { recursive: true, force: true }));
  const db = openDb(":memory:");
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-25 10:00").id;
  const pid = mk("demo");
  const other = mk("other");
  const run = (projectId: number) =>
    insertRun(db, { project_id: projectId, task_id: null, agent: "dev-1", role: "worker", engine: "claude", started: "2026-12-01 10:00:00" }).id;
  const app = Fastify();
  registerErrorHandler(app);
  registerRunFeed(app, withLogs ? { db, logsDir } : { db });
  return { app, db, logsDir, pid, other, run };
}

function assertError(res: { statusCode: number; body: string }, code: number, error: string, text: string): void {
  assert.equal(res.statusCode, code);
  const e = ApiErrorSchema.parse(JSON.parse(res.body));
  assert.equal(e.error, error);
  assert.match(e.message, new RegExp(text));
}

test("GET …/runs/:id/feed: лог из файла разобран в пункты", async (t) => {
  const s = setup(t);
  const id = s.run(s.pid);
  const log = [
    "2026-12-01 10:00:00 start worker dev-1 · SPR-1-X-A · claude",
    "2026-12-01 10:00:01 text думаю\\nдальше",
    "2026-12-01 10:00:02 step Read: app/a.ts",
    "2026-12-01 10:00:03 step Read: app/b.ts",
    "2026-12-01 10:00:04 step Bash: npm test",
    "2026-12-01 10:00:05 end ok, код 0",
    "",
  ].join("\n");
  fs.writeFileSync(runLogPath(s.logsDir, id), log);
  const res = await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/${id}/feed` });
  assert.equal(res.statusCode, 200);
  const feed = RunFeedSchema.parse(res.json());
  assert.equal(feed.run_id, id);
  assert.equal(feed.truncated, false);
  assert.equal(feed.bytes, Buffer.byteLength(log));
  assert.deepEqual(feed.items.map((i) => i.kind), ["start", "think", "read", "run", "end"]);
  assert.equal(feed.items[1]!.text, "думаю\nдальше");
  assert.equal(feed.items[2]!.title, "прочитал 2 файла");
  assert.equal(feed.items[3]!.title, "запустил npm test");
});

test("GET …/runs/:id/feed: запуск другого проекта — 404 not_found", async (t) => {
  const s = setup(t);
  const id = s.run(s.other);
  fs.writeFileSync(runLogPath(s.logsDir, id), "2026-12-01 10:00:00 text секрет\n");
  assertError(await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/${id}/feed` }), 404, "not_found", `Запуск ${id} не найден`);
  // тот же запуск из своего проекта отдаётся — 404 выше именно из-за проекта
  const ok = await s.app.inject({ method: "GET", url: `/api/projects/${s.other}/runs/${id}/feed` });
  assert.equal(ok.statusCode, 200);
});

test("GET …/runs/:id/feed: нечисловой id запуска и неизвестный проект — 404 not_found", async (t) => {
  const s = setup(t);
  s.run(s.pid);
  assertError(await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/1x/feed` }), 404, "not_found", "Запуск 1x не найден");
  assertError(await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/-1/feed` }), 404, "not_found", "Запуск -1 не найден");
  assertError(await s.app.inject({ method: "GET", url: `/api/projects/999/runs/1/feed` }), 404, "not_found", "Проект 999 не найден");
  assertError(await s.app.inject({ method: "GET", url: `/api/projects/abc/runs/1/feed` }), 404, "not_found", "Проект abc не найден");
});

test("GET …/runs/:id/feed: нет файла лога — пустая лента", async (t) => {
  const s = setup(t);
  const id = s.run(s.pid);
  const res = await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/${id}/feed` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { run_id: id, items: [], truncated: false, bytes: 0 });
});

test("register(app, ctx): продакшн-путь берёт logsDir из ApiContext", async (t) => {
  const s = setup(t);
  const id = s.run(s.pid);
  fs.writeFileSync(runLogPath(s.logsDir, id), "2026-12-01 10:00:00 step Bash: npm test\n");
  const url = `/api/projects/${s.pid}/runs/${id}/feed`;
  const viaCtx = (ctx: Partial<ApiContext>) => {
    const app = Fastify();
    registerErrorHandler(app);
    register(app, ctx as ApiContext);
    return app;
  };
  const withLogs = await viaCtx({ db: s.db, logsDir: s.logsDir }).inject({ method: "GET", url });
  assert.equal(withLogs.statusCode, 200);
  assert.deepEqual(RunFeedSchema.parse(withLogs.json()).items.map((i) => i.title), ["запустил npm test"]);
  const noLogs = await viaCtx({ db: s.db, logsDir: undefined }).inject({ method: "GET", url });
  assert.deepEqual(noLogs.json(), { run_id: id, items: [], truncated: false, bytes: 0 });
  // подключается и автозагрузкой: export register есть у модуля
  const mod: ApiModule = await import("../src/api/run-feed.ts");
  assert.equal(mod.register, register);
});

test("GET …/runs/:id/feed: одиночный \\r в строке лога (прогресс) — 200, заголовок и текст без \\r", async (t) => {
  const s = setup(t);
  const id = s.run(s.pid);
  const log = ["2026-12-01 10:00:00 step Bash: npm i 10%\r20%", "2026-12-01 10:00:01 text шаг\r", "\r", ""].join("\n");
  fs.writeFileSync(runLogPath(s.logsDir, id), log);
  const res = await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/${id}/feed` });
  assert.equal(res.statusCode, 200);
  const feed = RunFeedSchema.parse(res.json());
  assert.deepEqual(feed.items.map((i) => [i.kind, i.title, i.text]), [
    ["run", "запустил npm i 10% 20%", "npm i 10% 20%"],
    ["think", "подумал", "шаг"],
  ]);
  for (const i of feed.items) assert.doesNotMatch(i.title + i.text, /\r/);
  assert.equal(feed.truncated, false);
});

test("GET …/runs/:id/feed: битый пункт пропускается с записью в лог, лента — 200", async (t) => {
  const s = setup(t);
  const id = s.run(s.pid);
  const lines: string[] = [];
  const app = Fastify({ logger: { level: "warn", stream: { write: (l: string) => void lines.push(l) } } });
  registerErrorHandler(app);
  const good = { kind: "run" as const, at: "2026-12-01 10:00:00", title: "запустил npm test", text: "npm test", count: 1 };
  registerRunFeed(app, {
    db: s.db,
    logsDir: s.logsDir,
    readFeed: async (_file, runId) => ({
      run_id: runId,
      items: [good, { ...good, at: "2026-12-01 10:00:01", title: "битый\rзаголовок" }],
      truncated: false,
      bytes: 10,
    }),
  });
  const res = await app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/${id}/feed` });
  assert.equal(res.statusCode, 200);
  const feed = RunFeedSchema.parse(res.json());
  assert.deepEqual(feed.items, [good]);
  assert.equal(feed.truncated, true);
  const warn = lines.map((l) => JSON.parse(l) as { msg: string; runId: number; at: string }).find((l) => /пропущен/.test(l.msg));
  assert.ok(warn, "пропуск записан в лог");
  assert.deepEqual([warn.runId, warn.at], [id, "2026-12-01 10:00:01"]);
});

test("GET …/runs/:id/feed: без папки логов — пустая лента, даже если файл есть", async (t) => {
  const s = setup(t, false);
  const id = s.run(s.pid);
  fs.writeFileSync(runLogPath(s.logsDir, id), "2026-12-01 10:00:00 text x\n");
  const res = await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/runs/${id}/feed` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { run_id: id, items: [], truncated: false, bytes: 0 });
});
