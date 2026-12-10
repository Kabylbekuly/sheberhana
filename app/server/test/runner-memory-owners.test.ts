import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { listRegistrations, resetMemoryRuntime } from "../src/memory/runtime.ts";

beforeEach(() => resetMemoryRuntime());

const until = async (cond: () => boolean) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 10000) throw new Error("условие не наступило");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function start(t: { after: (f: () => void | Promise<void>) => void }, run: (job: EngineJob) => AsyncIterable<EngineEvent>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-mem-own-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, review: false }), "2026-11-27 04:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const id = "SPR-82-SERVER-MEM1";
  board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: ["src/x/"] }));
  const engine: EngineAdapter = { name: "claude", run };
  const pool = createPool({ db, board, bus, mergeQueue: createMergeQueue({ db, board }), engines: { claude: engine }, pollMs: 20 });
  t.after(() => pool.stopAll());
  await pool.start(p.id, { count: 1, engine: "claude" });
  return { db, pool, p, id };
}

test("onStart регистрирует исполнителя с проектом, task_id и run_id; повторный старт заменяет; конец освобождает", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const seen: number[] = [];
  const { db, p, id } = await start(t, async function* (job) {
    job.onStart?.(4321);
    seen.push(listRegistrations().length);
    job.onStart?.(4322); // новая попытка
    seen.push(listRegistrations().length);
    await gate;
    yield { type: "end", exit_code: 0 };
  });
  await until(() => listRegistrations().length === 1 && listRegistrations()[0]!.rootPid === 4322);
  const reg = listRegistrations()[0]!;
  assert.equal(reg.owner.kind, "runner");
  assert.equal(reg.owner.project_id, p.id);
  assert.equal(reg.owner.task_id, id);
  const runId = runningRuns(db, p.id)[0]!.id;
  assert.equal(reg.owner.run_id, runId);
  assert.equal(reg.owner.key, `runner:${runId}`);
  assert.deepEqual(seen, [1, 1], "старая регистрация заменена, а не накоплена");
  // setRunPid сохранён
  assert.equal((db.prepare("SELECT pid FROM runs").get() as { pid: number }).pid, 4322);
  release();
  await until(() => listRegistrations().length === 0);
});

test("исключение движка освобождает регистрацию", async (t) => {
  const { db } = await start(t, async function* (job) {
    job.onStart?.(4331);
    throw new Error("сбой движка");
    // eslint-disable-next-line no-unreachable
    yield { type: "end", exit_code: 0 };
  });
  await until(() => (db.prepare("SELECT count(*) AS n FROM runs WHERE finished IS NOT NULL").get() as { n: number }).n > 0);
  assert.equal(listRegistrations().length, 0);
});

test("остановка (отмена) освобождает регистрацию", async (t) => {
  const { pool, p } = await start(t, async function* (job) {
    job.onStart?.(4341);
    await new Promise<void>((r) => job.signal.addEventListener("abort", () => r(), { once: true }));
    yield { type: "end", exit_code: null, error: "остановлен" };
  });
  await until(() => listRegistrations().length === 1);
  await pool.stop(p.id);
  assert.equal(listRegistrations().length, 0);
});

test("запуск без pid (сбой spawn) ничего не регистрирует", async (t) => {
  const { db } = await start(t, async function* () {
    yield { type: "end", exit_code: 1, error: "spawn failed" };
  });
  await until(() => (db.prepare("SELECT count(*) AS n FROM runs WHERE finished IS NOT NULL").get() as { n: number }).n > 0);
  assert.equal(listRegistrations().length, 0);
});
