import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, listRuns } from "../src/db/runs.ts";
import { getTask, insertTask } from "../src/db/tasks.ts";
import { hasRunDoc, indexStats, searchRunDocs } from "../src/db/run-search.ts";
import { indexPending, indexRun, indexTask, pendingCount } from "../src/search/indexer.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { makeTick } from "../src/jobs/run-search.ts";

const T0 = "2026-12-10 10:00";

function setup(t: { after: (f: () => void) => void }) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idx-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { db, pid, dir };
}

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id, project_id: pid, title: `Задача ${id}`, sprint: 1, area: "SERVER", priority: "P1", status: "work", owner: "a",
    branch: `task/${id}`, scope: ["app/x.ts"], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0,
    created: T0, updated: T0, ...extra,
  };
}

function mkRun(db: DatabaseSync, pid: number, taskId: string | null, finish = true): number {
  const r = insertRun(db, { project_id: pid, task_id: taskId, agent: "a", role: "worker", engine: "claude", started: "2026-12-10 10:00:00" });
  if (finish) finishRun(db, r.id, { finished: "2026-12-10 10:01:00", status: "ok", exit_code: 0, seconds: 60 });
  return r.id;
}

function writeLog(dir: string, id: number, text: string): void {
  fs.writeFileSync(path.join(dir, `run-${id}.log`), `2026-12-10 10:00:01 text ${text}\n2026-12-10 10:00:02 end ok, код 0 · готово\n`);
}

test("запуск индексируется и находится; повтор не дублирует", async (t) => {
  const s = setup(t);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "");
  const id = mkRun(s.db, s.pid, "SPR-1-SERVER-A");
  writeLog(s.dir, id, "починил квазиморфный парсер");
  assert.equal(await indexRun(s.db, s.dir, id), true);
  assert.equal(await indexRun(s.db, s.dir, id), true);
  assert.ok(hasRunDoc(s.db, s.pid, "run", String(id)));
  assert.equal(indexStats(s.db, s.pid).indexed, 1);
  const found = searchRunDocs(s.db, s.pid, { q: "квазиморфный", limit: 5 });
  assert.equal(found.total, 1);
  assert.equal(found.hits[0]!.runId, id);
  assert.equal(found.hits[0]!.kind, "run");
});

test("незавершённый запуск и несуществующий номер не индексируются", async (t) => {
  const s = setup(t);
  const id = mkRun(s.db, s.pid, null, false);
  assert.equal(await indexRun(s.db, s.dir, id), false);
  assert.equal(await indexRun(s.db, s.dir, 999), false);
  assert.equal(indexStats(s.db, s.pid).indexed, 0);
});

test("нет журнала или журнал — мусор: документ из записи запуска, без исключения", async (t) => {
  const s = setup(t);
  const a = mkRun(s.db, s.pid, null);
  const b = mkRun(s.db, s.pid, null);
  fs.writeFileSync(path.join(s.dir, `run-${b}.log`), Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x0a, 0x80]));
  assert.equal(await indexRun(s.db, s.dir, a), true);
  assert.equal(await indexRun(s.db, s.dir, b), true);
  assert.equal(await indexRun(s.db, path.join(s.dir, "нет-такой-папки"), a), true);
  assert.equal(indexStats(s.db, s.pid).indexed, 2);
});

test("сбой записи не падает наружу, а доходит до onError", async (t) => {
  const s = setup(t);
  const id = mkRun(s.db, s.pid, null);
  s.db.exec("DROP TABLE run_docs_fts");
  const errors: string[] = [];
  assert.equal(await indexRun(s.db, s.dir, id, (m) => errors.push(m)), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, new RegExp(`запуск ${id}`));
  assert.equal(await indexRun(s.db, s.dir, id), false);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "");
  assert.equal(await indexTask(s.db, s.pid, "SPR-1-SERVER-A", (m) => errors.push(m)), false);
  assert.equal(errors.length, 2);
});

test("задача: Цель и Итог находятся; без изменений не переписывается; изменилась — снова в очереди", async (t) => {
  const s = setup(t);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "## Цель\nналадить зефирную выгрузку\n\n## Итог\nсделано\n");
  assert.equal(await indexTask(s.db, s.pid, "SPR-1-SERVER-A"), true);
  assert.equal(await indexTask(s.db, s.pid, "nope"), false);
  assert.equal(searchRunDocs(s.db, s.pid, { q: "зефирную", limit: 5, kind: "task" }).total, 1);
  assert.equal(pendingCount(s.db), 0);
  s.db.prepare("UPDATE tasks SET updated = '2026-12-11 09:30' WHERE id = ?").run("SPR-1-SERVER-A");
  assert.equal(pendingCount(s.db), 1);
  assert.equal(await indexPending(s.db, s.dir), 0);
  assert.equal(indexStats(s.db, s.pid).indexed, 1);
});

test("indexPending: порция ограничена, остаток уменьшается, новые сначала", async (t) => {
  const s = setup(t);
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    const id = mkRun(s.db, s.pid, null);
    writeLog(s.dir, id, `слово${i}`);
    ids.push(id);
  }
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "");
  mkRun(s.db, s.pid, null, false); // идущий запуск в очередь не попадает
  assert.equal(pendingCount(s.db), 6);
  assert.equal(await indexPending(s.db, s.dir, { batch: 2 }), 4);
  assert.ok(hasRunDoc(s.db, s.pid, "run", String(ids[4])));
  assert.ok(hasRunDoc(s.db, s.pid, "run", String(ids[3])));
  assert.ok(!hasRunDoc(s.db, s.pid, "run", String(ids[2])));
  assert.equal(await indexPending(s.db, s.dir, { batch: 2 }), 2);
  assert.equal(await indexPending(s.db, s.dir, { batch: 2 }), 0);
  assert.equal(indexStats(s.db, s.pid).indexed, 6);
  assert.equal(await indexPending(s.db, s.dir, { batch: 2 }), 0);
  // порция по умолчанию — 20
  for (let i = 0; i < 25; i++) mkRun(s.db, s.pid, null);
  assert.equal(await indexPending(s.db, s.dir), 5);
});

test("indexPending при сбое записи не бросает; остаток не уменьшается", async (t) => {
  const s = setup(t);
  mkRun(s.db, s.pid, null);
  s.db.exec("DROP TABLE run_docs_fts");
  const errors: string[] = [];
  assert.equal(await indexPending(s.db, s.dir, { onError: (m) => errors.push(m) }), 1);
  assert.equal(errors.length, 1);
});

test("фоновый тик: за несколько тиков индексирует всё порциями; параллельный тик пропускается; сбой в лог", async (t) => {
  const s = setup(t);
  for (let i = 0; i < 5; i++) mkRun(s.db, s.pid, null);
  const home = path.dirname(s.dir);
  const logs: string[] = [];
  const tick = makeTick({ db: s.db, home, logError: (m) => logs.push(m) }, 2);
  const first = tick();
  assert.equal(await tick(), null); // предыдущий тик ещё идёт
  assert.equal(await first, 3);
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  assert.equal(indexStats(s.db, s.pid).indexed, 5);
  assert.deepEqual(logs, []);
  s.db.exec("DROP TABLE runs");
  assert.equal(await tick(), null);
  assert.equal(logs.length, 1);
});

// ---- хук в worker-execute: запуск через настоящий раннер ----

async function runnerSetup(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-idx-run-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const logsDir = path.join(root, "logs");
  fs.mkdirSync(logsDir);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", commands: ["npm test"] }), "2026-11-25 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "ONE", scope: ["src/SPR-1-A-ONE/"] }));
  const lines: string[] = [];
  const opts = (): WorkerOptions => ({
    db, board, bus, projectId: pid, name: "w1", engine: "fake", engines: { fake: createFakeAdapter({ delayMs: 5 }) },
    review: false, budget: {}, runStart: "2000-01-01 00:00:00", pollMs: 20, signal: new AbortController().signal,
    peers: () => [], setIdle: () => {}, log: (l) => lines.push(l), logsDir,
  });
  return { db, pid, lines, opts };
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
}

test("после завершения запуска документ запуска и задачи есть в индексе", async (t) => {
  const s = await runnerSetup(t);
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const run = listRuns(s.db, { projectId: s.pid })[0]!;
  await waitFor(() => hasRunDoc(s.db, s.pid, "run", String(run.id)) && hasRunDoc(s.db, s.pid, "task", "SPR-1-A-ONE"));
  assert.ok(hasRunDoc(s.db, s.pid, "run", String(run.id)));
  assert.ok(hasRunDoc(s.db, s.pid, "task", "SPR-1-A-ONE"));
});

test("сбой индексации после запуска не меняет итог запуска и задачи, причина в логе", async (t) => {
  const s = await runnerSetup(t);
  s.db.exec("DROP TABLE run_docs_fts");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  const run = listRuns(s.db, { projectId: s.pid })[0]!;
  assert.equal(run.status, "ok");
  await waitFor(() => s.lines.some((l) => l.includes("индекс поиска")));
  assert.ok(s.lines.some((l) => l.includes("индекс поиска")), s.lines.join("\n"));
});
