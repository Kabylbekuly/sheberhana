import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, updateTask } from "../src/db/tasks.ts";
import { finishRun, getRun, insertRun, runningRuns, setRunPid } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { recoverAfterRestart } from "../src/runner/restart.ts";

const T = "2026-11-27 04:00:00";
const T1 = "SPR-26-SERVER-RT1";
const T2 = "SPR-26-SERVER-RT2";
const T3 = "SPR-26-SERVER-RT3";
const T4 = "SPR-26-SERVER-RT4";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-restart", review: true }), "2026-11-27 04:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  return { db, pid: p.id, board, bus };
}

/** Задача в нужном состоянии: создаётся через доску, состояние выставляется прямо в базе. */
function task(
  board: ReturnType<typeof createBoard>,
  db: ReturnType<typeof openDb>,
  projectId: number,
  id: string,
  patch: { status: "new" | "work" | "review" | "done"; owner?: string; reviewer?: string },
) {
  board.create(projectId, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  updateTask(db, projectId, id, patch);
  return getTask(db, projectId, id)!;
}

function runOf(db: ReturnType<typeof openDb>, projectId: number, agent: string, pid: number | null) {
  const run = insertRun(db, {
    project_id: projectId,
    task_id: T1,
    agent,
    role: "worker",
    engine: "claude",
    started: T,
    model_source: "agent",
    model_reason: "тест",
  });
  if (pid !== null) setRunPid(db, run.id, pid);
  return run;
}

/** Подмена процессов: какие группы живы, что сказать о принадлежности и что записано в kill (pid группы). */
function fakeOs(alive: Set<number>, opts: { engineOwned?: boolean; dieAfterTerm?: boolean } = {}) {
  const sent: { pid: number; sig: NodeJS.Signals }[] = [];
  return {
    sent,
    kill(pid: number, sig: NodeJS.Signals) {
      sent.push({ pid, sig });
      if (sig === "SIGTERM" && opts.dieAfterTerm !== false) alive.delete(pid);
      if (sig === "SIGKILL") alive.delete(pid);
    },
    isAlive: (pid: number) => alive.has(pid),
    ownedByEngine: () => opts.engineOwned ?? true,
  };
}

test("перезапуск: задача в work без исполнителя — в new с причиной, ветка и журнал на месте", async () => {
  const { db, pid, board } = setup();
  task(board, db, pid, T1, { status: "work", owner: "dev-1" });
  const rep = await recoverAfterRestart({ db, board, ...fakeOs(new Set()), waitMs: 0 });
  const t = getTask(db, pid, T1)!;
  assert.equal(t.status, "new");
  assert.equal(t.owner, undefined);
  assert.equal(t.branch, `task/${T1}`);
  const release = getTaskDetail(db, pid, T1)!.events.filter((e) => e.kind === "release").at(-1)!;
  assert.match(release.text, /сервис перезапущен, исполнитель dev-1 пропал/);
  assert.match(release.text, /ветка task\/SPR-26-SERVER-RT1 сохранена/);
  assert.deepEqual(rep.released, [T1]);
});

test("перезапуск: задача на проверке — проверка освобождена, задача остаётся в review", async () => {
  const { db, pid, board } = setup();
  task(board, db, pid, T2, { status: "review", owner: "dev-1", reviewer: "rev-1" });
  await recoverAfterRestart({ db, board, ...fakeOs(new Set()), waitMs: 0 });
  const t = getTask(db, pid, T2)!;
  assert.equal(t.status, "review");
  assert.equal(t.reviewer, undefined);
  const ev = getTaskDetail(db, pid, T2)!.events.filter((e) => e.kind === "review_release").at(-1)!;
  assert.match(ev.text, /сервис перезапущен, исполнитель rev-1 пропал/);
});

test("перезапуск: задачи в new и done не трогаются", async () => {
  const { db, pid, board } = setup();
  task(board, db, pid, T3, { status: "new" });
  task(board, db, pid, T4, { status: "done", owner: "dev-1" });
  await recoverAfterRestart({ db, board, ...fakeOs(new Set()), waitMs: 0 });
  assert.equal(getTask(db, pid, T3)!.status, "new");
  assert.equal(getTask(db, pid, T4)!.status, "done");
});

test("незавершённый запуск с живым процессом: группа снята SIGTERM, запуск — interrupted", async () => {
  const { db, pid, board } = setup();
  const run = runOf(db, pid, "dev-1", 4242);
  const os = fakeOs(new Set([4242]));
  const rep = await recoverAfterRestart({ db, board, ...os, waitMs: 0 });
  // SIGCONT первым: группа могла быть остановлена по памяти (SIGSTOP), и SIGTERM до неё иначе не дойдёт
  assert.deepEqual(os.sent, [{ pid: 4242, sig: "SIGCONT" }, { pid: 4242, sig: "SIGTERM" }]);
  const done = getRun(db, run.id)!;
  assert.equal(done.status, "interrupted");
  assert.equal(done.exit_code, null);
  assert.ok(done.finished);
  assert.equal(runningRuns(db).length, 0);
  assert.deepEqual(rep.killed, [4242]);
  assert.deepEqual(rep.interrupted, [run.id]);
});

test("процесс, пережививший SIGTERM, получает SIGKILL", async () => {
  const { db, pid, board } = setup();
  runOf(db, pid, "dev-1", 555);
  const os = fakeOs(new Set([555]), { dieAfterTerm: false });
  await recoverAfterRestart({ db, board, ...os, waitMs: 0 });
  assert.deepEqual(os.sent, [
    { pid: 555, sig: "SIGCONT" },
    { pid: 555, sig: "SIGTERM" },
    { pid: 555, sig: "SIGKILL" },
  ]);
});

test("pid переиспользован чужим процессом: не трогаем, запуск всё равно помечается прерванным", async () => {
  const { db, pid, board } = setup();
  const run = runOf(db, pid, "dev-1", 777);
  const os = fakeOs(new Set([777]), { engineOwned: false });
  const rep = await recoverAfterRestart({ db, board, ...os, waitMs: 0 });
  assert.deepEqual(os.sent, []);
  assert.equal(getRun(db, run.id)!.status, "interrupted");
  assert.deepEqual(rep.killed, []);
});

test("запуск без pid (процесс не успел стартовать): ничего не убиваем, запуск прерван", async () => {
  const { db, pid, board } = setup();
  const run = runOf(db, pid, "dev-1", null);
  const os = fakeOs(new Set());
  await recoverAfterRestart({ db, board, ...os, waitMs: 0 });
  assert.deepEqual(os.sent, []);
  assert.equal(getRun(db, run.id)!.status, "interrupted");
});

test("завершённые запуски не затрагиваются", async () => {
  const { db, pid, board } = setup();
  const run = runOf(db, pid, "dev-1", 900);
  finishRun(db, run.id, { finished: T, status: "ok", exit_code: 0, seconds: 5 });
  const os = fakeOs(new Set([900]));
  await recoverAfterRestart({ db, board, ...os, waitMs: 0 });
  assert.deepEqual(os.sent, []);
  assert.equal(getRun(db, run.id)!.status, "ok");
});

test("перезапуск на пустой базе ничего не делает и не падает", async () => {
  const { db, board } = setup();
  const rep = await recoverAfterRestart({ db, board, ...fakeOs(new Set()), waitMs: 0 });
  assert.deepEqual(rep, { killed: [], interrupted: [], released: [] });
});

test("исполнитель пишет pid движка в запуск: pool → worker → onStart → runs.pid", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-restart-pid-")));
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
  const id = "SPR-26-SERVER-RT5";
  board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: ["src/x/"] }));
  // движок: сообщает pid и ждёт отмены — как долгий процесс claude
  const engine: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      job.onStart?.(4321);
      await new Promise<void>((r) => job.signal.addEventListener("abort", () => r(), { once: true }));
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  };
  const pool = createPool({ db, board, bus, mergeQueue: createMergeQueue({ db, board }), engines: { claude: engine }, pollMs: 20 });
  t.after(() => pool.stopAll());

  await pool.start(p.id, { count: 1, engine: "claude" });
  const pidOf = () => (db.prepare("SELECT pid FROM runs").get() as { pid: number | null } | undefined)?.pid ?? null;
  const t0 = Date.now();
  while (runningRuns(db, p.id).length === 0 || pidOf() === null) {
    if (Date.now() - t0 > 10000) throw new Error("запуск не записал pid");
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(pidOf(), 4321);
  await pool.stop(p.id);
  assert.equal(runningRuns(db, p.id).length, 0);
});

test("остановленная по памяти группа (SIGSTOP) после падения сервиса: SIGCONT, затем SIGTERM снимает её", async () => {
  const { db, pid, board } = setup();
  const run = runOf(db, pid, "dev-1", 777);
  const alive = new Set([777]);
  const stopped = new Set([777]);
  const sent: NodeJS.Signals[] = [];
  const rep = await recoverAfterRestart({
    db,
    board,
    kill(p: number, sig: NodeJS.Signals) {
      sent.push(sig);
      if (sig === "SIGCONT") stopped.delete(p);
      // остановленный процесс держит SIGTERM в ожидании, пока его не разморозят
      if (sig === "SIGTERM" && !stopped.has(p)) alive.delete(p);
      if (sig === "SIGKILL") alive.delete(p);
    },
    isAlive: (p: number) => alive.has(p),
    ownedByEngine: () => true,
    waitMs: 0,
  });
  assert.deepEqual(sent, ["SIGCONT", "SIGTERM"]);
  assert.equal(alive.size, 0);
  assert.deepEqual(rep.killed, [777]);
  assert.equal(getRun(db, run.id)!.status, "interrupted");
});

test("остановленная группа чужого процесса (не движок) не получает ни SIGCONT, ни SIGTERM", async () => {
  const { db, pid, board } = setup();
  runOf(db, pid, "dev-1", 778);
  const os = fakeOs(new Set([778]), { engineOwned: false });
  const rep = await recoverAfterRestart({ db, board, ...os, waitMs: 0 });
  assert.deepEqual(os.sent, []);
  assert.deepEqual(rep.killed, []);
});
