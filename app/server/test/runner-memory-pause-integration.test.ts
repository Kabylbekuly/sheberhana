import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { MemoryPressure, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setRunLimit } from "../src/db/settings.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { createMemoryPause } from "../src/runner/memory-pause.ts";
import { watchdogEnv } from "../src/runner/run-watchdog.ts";

// pool → worker → launch → контроллер паузы → watchdog / finishRun / runner.state.
// Память и сигналы подменены, настоящие процессы и служба владельца не используются.

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-mempause-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt" }), "2026-11-25 10:00");
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  // движок сообщает pid группы и ждёт «ворота»: так тест держит запуск живым сколько нужно
  const fake = createFakeAdapter({ delayMs: 10 });
  const gates = new Map<string, () => void>();
  const pids: Record<string, number> = { "fake-1": 41001, "fake-2": 41002 };
  const gated: EngineAdapter = {
    ...fake,
    async *run(job: EngineJob) {
      job.onStart?.(pids[job.agent]!);
      await new Promise<void>((res) => {
        gates.set(job.agent, res);
        job.signal?.addEventListener("abort", () => res(), { once: true });
      });
      yield* fake.run(job);
    },
  };
  let pressure: MemoryPressure | undefined = "normal";
  const sent: string[] = [];
  const memoryPause = createMemoryPause({
    probe: () => pressure,
    kill: (pid, sig) => void sent.push(`${sig}:${pid}`),
    criticalMs: 30,
    calmMs: 30,
    tickMs: 5,
  });
  const pool = createPool({ db, board, bus, mergeQueue, engines: { fake: gated }, pollMs: 20, memoryPause });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  return { db, pid, board, pool, mk, seen, sent, gates, memoryPause, setPressure: (p: MemoryPressure | undefined) => void (pressure = p) };
}

type S = Awaited<ReturnType<typeof setup>>;

async function twoRunners(s: S) {
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-B-TWO");
  await s.pool.start(s.pid, { count: 1, engine: "fake" });
  await until(() => s.memoryPause.state().registered === 1);
  await s.pool.start(s.pid, { count: 1, engine: "fake" });
  await until(() => s.memoryPause.state().registered === 2);
}

test("critical → SIGSTOP младшего (fake-2), другой не тронут; runner.state и list несут паузу; без повторов", async (t) => {
  const s = await setup(t);
  await twoRunners(s);
  s.setPressure("critical");
  await until(() => s.sent.length > 0);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(s.sent, ["SIGSTOP:41002"]);
  const paused = s.pool.list(s.pid).find((r) => r.name === "fake-2")!;
  assert.ok(paused.memory_paused_since, "в списке проекта есть начало паузы");
  assert.equal(paused.alive, true);
  assert.equal(paused.task_id !== null, true, "слот и задача сохранены");
  assert.equal(s.pool.listAll().find((r) => r.name === "fake-2")!.memory_paused_since, paused.memory_paused_since);
  assert.equal(s.pool.list(s.pid).find((r) => r.name === "fake-1")!.memory_paused_since, undefined);
  const ev = s.seen.filter((e) => e.type === "runner.state" && e.name === "fake-2" && e.memory_paused_since);
  assert.ok(ev.length >= 1, "runner.state сообщил о паузе");
  // задача на паузе остаётся в work у того же исполнителя
  assert.equal(getTask(s.db, s.pid, "SPR-1-B-TWO")?.status ?? getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "work");

  s.setPressure("normal");
  await until(() => s.sent.length === 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(s.sent, ["SIGSTOP:41002", "SIGCONT:41002"]);
  const after = s.pool.list(s.pid).find((r) => r.name === "fake-2")!;
  assert.equal(after.memory_paused_since, undefined);
  assert.ok((after.memory_paused_ms ?? 0) > 0);
  const resumed = s.seen.filter((e) => e.type === "runner.state" && e.name === "fake-2").at(-1)!;
  assert.equal(resumed.type === "runner.state" && resumed.memory_paused_since, undefined);
  // новая пауза — новый интервал, сумма копится
  const first = after.memory_paused_ms!;
  s.setPressure("critical");
  await until(() => s.sent.length === 3);
  s.setPressure("normal");
  await until(() => s.sent.length === 4);
  assert.ok(s.pool.list(s.pid).find((r) => r.name === "fake-2")!.memory_paused_ms! >= first);
  for (const g of s.gates.values()) g();
  await until(() => s.pool.list(s.pid).every((r) => !r.alive));
  // запуск закончен — регистраций нет
  assert.equal(s.memoryPause.state().registered, 0);
});

test("паузы не идут в seconds запуска; запуск заканчивается штатно, а пауза не заменяет исполнителя", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await s.pool.start(s.pid, { count: 1, engine: "fake" });
  await until(() => s.memoryPause.state().registered === 1);
  s.setPressure("critical");
  await until(() => s.sent.length === 1);
  await new Promise((r) => setTimeout(r, 2200));
  s.setPressure("normal");
  await until(() => s.sent.length === 2);
  s.gates.get("fake-1")!();
  await until(() => s.pool.list(s.pid).every((r) => !r.alive));
  const run = listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-A-ONE" })[0]!;
  assert.ok(run.finished);
  // всего прошло больше 2 с, из них больше 2 с — пауза: в seconds остаётся почти ноль
  assert.ok((run.seconds ?? 99) <= 1, `seconds: ${run.seconds}`);
  assert.equal(s.pool.list(s.pid).length, 1, "тот же исполнитель, замены нет");
});

test("сторож запуска: время паузы любой длины не ведёт к прерыванию по run_max_min", async (t) => {
  const s = await setup(t);
  setRunLimit(s.db, "run_max_min", 1);
  const saved = { ...watchdogEnv };
  let fake = 1_000_000;
  watchdogEnv.now = () => fake;
  watchdogEnv.tickMs = 5;
  t.after(() => Object.assign(watchdogEnv, saved));
  s.mk("SPR-1-A-ONE");
  await s.pool.start(s.pid, { count: 1, engine: "fake" });
  await until(() => s.memoryPause.state().registered === 1);
  s.setPressure("critical");
  await until(() => s.sent.length === 1);
  // за время паузы «прошёл» час: без исключения сторож давно прервал бы запуск
  fake += 60 * 60_000;
  await new Promise((r) => setTimeout(r, 80));
  s.setPressure("normal");
  await until(() => s.sent.length === 2);
  await new Promise((r) => setTimeout(r, 80));
  s.gates.get("fake-1")!();
  await until(() => s.pool.list(s.pid).every((r) => !r.alive));
  const detail = getTaskDetail(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.ok(!detail.events.some((e) => /шёл дольше|молчал/.test(e.text)), "сторож не сработал");
  assert.notEqual(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "hold");
});

test("stop при остановленной группе: сначала SIGCONT, исполнитель выходит штатно, регистрации нет", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await s.pool.start(s.pid, { count: 1, engine: "fake" });
  await until(() => s.memoryPause.state().registered === 1);
  s.setPressure("critical");
  await until(() => s.sent.length === 1);
  assert.deepEqual(await s.pool.stop(s.pid, "fake-1"), ["fake-1"]);
  assert.deepEqual(s.sent, ["SIGSTOP:41001", "SIGCONT:41001"]);
  assert.equal(s.memoryPause.state().registered, 0);
  assert.equal(s.memoryPause.state().paused, null);
  const r = s.pool.list(s.pid)[0]!;
  assert.equal(r.alive, false);
  assert.equal(r.memory_paused_since, undefined);
  const run = listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-A-ONE" })[0]!;
  assert.equal(run.status, "stopped");
  // дальше critical никого не трогает: исполнителей нет
  await new Promise((r2) => setTimeout(r2, 80));
  assert.equal(s.sent.length, 2);
});

test("stopEverything и stopAll размораживают остановленную группу", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await s.pool.start(s.pid, { count: 1, engine: "fake" });
  await until(() => s.memoryPause.state().registered === 1);
  s.setPressure("critical");
  await until(() => s.sent.length === 1);
  await s.pool.stopEverything();
  assert.deepEqual(s.sent, ["SIGSTOP:41001", "SIGCONT:41001"]);
  assert.equal(s.pool.list(s.pid)[0]!.alive, false);
});
