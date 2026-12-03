import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Agent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { agentEngine, runWorker, taskEngine } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const START = "2000-01-01 00:00:00";

/** Подделка, которая запоминает задания и закрывает задачу как fake (done / approve через job.session). */
function recordingAdapter(jobs: EngineJob[]): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 5 });
  return {
    name: "fake",
    run(job) {
      jobs.push(job);
      return fake.run(job);
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }, commands: string[] = ["npm test"]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agent-")));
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
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt", commands }),
    "2026-11-25 10:00",
  );
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const lines: string[] = [];
  const jobs: EngineJob[] = [];
  const agent = (a: Partial<Omit<Agent, "id">> & { name: string; role: Agent["role"] }): Agent =>
    insertAgent(db, { engine: "fake", allowed_commands: [], ...a });
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: extra.agent?.name ?? "w1",
    engine: "fake",
    engines: { fake: recordingAdapter(jobs) },
    review: false,
    budget: {},
    runStart: START,
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  return { db, pid, board, seen, mk, lines, jobs, agent, opts };
}

test("исполнитель-агент: инструкция в задании, команды проекта и агента, agent_id в runs, owner = имя агента", async (t) => {
  const s = await setup(t, ["npm test", "make"]);
  const a = s.agent({ name: "builder", role: "worker", instruction: "Пиши коротко.", allowed_commands: ["make", "cargo test"] });
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts({ agent: a }));
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.equal(task.owner, "builder");
  assert.equal(s.jobs.length, 1);
  const job = s.jobs[0]!;
  assert.equal(job.role, "worker");
  assert.equal(job.agent, "builder");
  assert.ok(job.prompt.endsWith("\n\nИнструкция агента «builder»:\nПиши коротко."), job.prompt);
  assert.deepEqual(job.allowedCommands, ["npm test", "make", "cargo test"]);
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.agent_id, a.id);
  assert.ok(s.lines.includes("builder запущен — агент, роль исполнитель"));
  const states = s.seen.filter((e) => e.type === "runner.state");
  assert.ok(states.length > 0);
  for (const e of states) {
    assert.equal(e.agent_id, a.id);
    assert.equal(e.role, "worker");
  }
});

test("модель агента важнее модели задачи; без модели агента — модель задачи", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "m1", role: "worker", model: "agent-model" });
  s.mk("SPR-1-A-ONE");
  s.board.update(s.pid, "SPR-1-A-ONE", { engine: "fake", model: "task-model" });
  await runWorker(s.opts({ agent: a, area: "A" }));
  assert.equal(s.jobs[0]!.model, "agent-model");
  assert.equal(listRuns(s.db, { projectId: s.pid })[0]!.model, "agent-model");
  assert.ok(s.lines.includes("m1 запущен — агент, роль исполнитель, область A"));

  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  const plain = { ...a };
  delete plain.model;
  assert.deepEqual(agentEngine(task, plain), { engine: "fake", model: "task-model", maxTurns: 80 });
  // движок агента важнее движка задачи: модель задачи для чужого движка не берётся
  assert.deepEqual(agentEngine(task, { ...plain, engine: "claude" }), { engine: "claude", maxTurns: 80 });
  assert.deepEqual(agentEngine(task, { ...a, engine: "claude" }), { engine: "claude", model: "agent-model", maxTurns: 80 });
  assert.equal(taskEngine(task, "x").model, "task-model");
});

test("исполнитель-агент не берёт задачу из review даже при включённой проверке", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await runWorker(s.opts({ review: true }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");
  const a = s.agent({ name: "builder", role: "worker" });
  const r = await runWorker(s.opts({ agent: a, review: true }));
  assert.equal(r.reason, "на проверке ждут задачи, проверить некому: нужен ещё исполнитель. Выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "review");
  assert.equal(task.reviewer ?? null, null);
  assert.deepEqual(s.jobs.map((j) => j.role), ["worker"]);
});

test("проверяющий-агент проверяет: инструкция есть, команд нет, agent_id в runs", async (t) => {
  const s = await setup(t, ["npm test"]);
  s.mk("SPR-1-A-ONE");
  await runWorker(s.opts({ review: true }));
  const a = s.agent({ name: "judge", role: "reviewer", instruction: "Смотри тесты.", allowed_commands: ["make"] });
  const r = await runWorker(s.opts({ agent: a, review: true }));
  assert.equal(r.reason, "проверять нечего, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "done");
  assert.equal(task.reviewer, "judge");
  const job = s.jobs.at(-1)!;
  assert.equal(job.role, "reviewer");
  assert.deepEqual(job.allowedCommands, []);
  assert.ok(job.prompt.endsWith("\n\nИнструкция агента «judge»:\nСмотри тесты."), job.prompt);
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.deepEqual(runs.map((x) => [x.role, x.agent_id ?? null]), [["worker", null], ["reviewer", a.id]]);
  assert.ok(s.lines.includes("judge запущен — агент, роль проверяющий"));
});

test("проверяющий-агент не берёт новые задачи и выходит при выключенной проверке", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const a = s.agent({ name: "judge", role: "reviewer" });
  const r1 = await runWorker(s.opts({ agent: a, review: true }));
  assert.equal(r1.reason, "проверять нечего, выхожу");
  const r2 = await runWorker(s.opts({ agent: a, review: false }));
  assert.equal(r2.reason, "в проекте проверка выключена — проверяющему нечего делать");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "new");
  assert.equal(task.owner ?? null, null);
  assert.equal(s.jobs.length, 0);
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 0);
});

test("проверяющий-агент ждёт, пока соседи работают над задачами", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const a = s.agent({ name: "judge", role: "reviewer" });
  let busy = true;
  const idle: boolean[] = [];
  const p = runWorker(
    s.opts({ agent: a, review: true, peers: () => [{ name: "w1", alive: true, idle: !busy }], setIdle: (v) => idle.push(v) }),
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(idle.includes(true));
  busy = false;
  const r = await p;
  assert.equal(r.reason, "проверять нечего, выхожу");
});

test("потолок агента останавливает до второй задачи", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "thrifty", role: "worker", budget_usd: 0.1 });
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-A-TWO");
  const r = await runWorker(s.opts({ agent: a }));
  assert.ok(r.reason.startsWith("потолок агента: "), r.reason);
  assert.ok(r.reason.includes(`потрачено $0.25 из $0.10 с ${START}`), r.reason);
  assert.ok(r.reason.endsWith(". Новых задач не беру"));
  const closed = ["SPR-1-A-ONE", "SPR-1-A-TWO"].filter((id) => getTask(s.db, s.pid, id)!.status === "done");
  assert.equal(closed.length, 1);
  assert.equal(s.jobs.length, 1);
});

test("потолок агента не считает чужие запуски", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await runWorker(s.opts());
  const a = s.agent({ name: "thrifty", role: "worker", budget_usd: 0.1 });
  s.mk("SPR-1-A-TWO");
  const r = await runWorker(s.opts({ agent: a }));
  assert.ok(r.reason.startsWith("потолок агента: "), r.reason);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")!.status, "done");
});

test("безымянный запуск без agent — без agent_id и прежняя строка старта", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.agent_id, undefined);
  assert.ok(s.lines.includes("w1 запущен"));
  assert.ok(!s.jobs[0]!.prompt.includes("Инструкция агента"));
  assert.deepEqual(s.jobs[0]!.allowedCommands, ["npm test"]);
  for (const e of s.seen.filter((x) => x.type === "runner.state")) {
    assert.equal("agent_id" in e, false);
    assert.equal("role" in e, false);
  }
});
