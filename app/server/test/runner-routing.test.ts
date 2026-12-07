import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Agent, Complexity, RoutingRules } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { routeHistory, setProjectRouting, setRouting } from "../src/db/routing.ts";
import { getTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const START = "2000-01-01 00:00:00";

const FAKE_RULES: RoutingRules = {
  easy: { engine: "fake", model: "fake-easy" },
  normal: { engine: "fake", model: "fake-normal" },
  hard: { engine: "fake", model: "fake-hard" },
};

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

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-routing-")));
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
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt", commands: [] }),
    "2026-11-25 10:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  const mk = (id: string, complexity: Complexity) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], complexity }));
  const lines: string[] = [];
  const jobs: EngineJob[] = [];
  const logsDir = path.join(root, "logs");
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
    logsDir,
    ...extra,
  });
  const runs = (id: string) => listRuns(db, { projectId: pid }).filter((r) => r.task_id === id).sort((a, b) => a.id - b.id);
  const journal = (id: string) => routeHistory(db, pid, id);
  return { db, pid, board, mk, lines, jobs, agent, opts, runs, journal, logsDir };
}

test("общее правило для лёгкой: модель правила, источник, сложность, причина и запись журнала с run_id", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  s.mk("SPR-1-A-ONE", "easy");
  await runWorker(s.opts());
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  const [run] = s.runs("SPR-1-A-ONE");
  assert.equal(run!.model, "fake-easy");
  assert.equal(run!.model_source, "global_rule");
  assert.equal(run!.complexity, "easy");
  assert.equal(run!.model_reason, "общее правило: лёгкая → fake-easy");
  assert.equal(s.jobs[0]!.model, "fake-easy");
  const note = s.journal("SPR-1-A-ONE").find((e) => e.text.startsWith("модель: "));
  assert.equal(note?.text, "модель: fake fake-easy — общее правило: лёгкая → fake-easy");
  assert.equal(note?.run_id, run!.id);
  const log = fs.readFileSync(path.join(s.logsDir, `run-${run!.id}.log`), "utf8");
  assert.ok(log.split("\n")[0]!.endsWith("· общее правило: лёгкая → fake-easy"), log);
});

test("правило проекта главнее общего", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  setProjectRouting(s.db, s.pid, { rules: { easy: null, normal: { engine: "fake", model: "proj-normal" }, hard: null }, escalate_after: null });
  s.mk("SPR-1-A-ONE", "normal");
  await runWorker(s.opts());
  const [run] = s.runs("SPR-1-A-ONE");
  assert.equal(run!.model, "proj-normal");
  assert.equal(run!.model_source, "project_rule");
  assert.equal(run!.complexity, "normal");
  assert.equal(run!.model_reason, "правило проекта: обычная → proj-normal");
});

test("модель задачи — источник task, повышения нет даже после неудач", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  const id = "SPR-1-A-QUIT";
  s.mk(id, "easy");
  s.board.update(s.pid, id, { engine: "fake", model: "task-model" });
  for (let i = 0; i < 3; i++) {
    await runWorker(s.opts());
    assert.equal(getTask(s.db, s.pid, id)!.status, "hold");
    s.board.resume(s.pid, id);
  }
  const runs = s.runs(id);
  assert.equal(runs.length, 3);
  for (const r of runs) {
    assert.equal(r.model, "task-model");
    assert.equal(r.model_source, "task");
    assert.equal(r.complexity, undefined);
    assert.equal(r.model_reason, "модель задачи: task-model");
  }
  assert.ok(!s.journal(id).some((e) => e.text.startsWith("модель повышена")));
});

test("агент с моделью — источник agent", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  const a = s.agent({ name: "builder", role: "worker", model: "agent-model" });
  s.mk("SPR-1-A-ONE", "easy");
  await runWorker(s.opts({ agent: a }));
  const [run] = s.runs("SPR-1-A-ONE");
  assert.equal(run!.model, "agent-model");
  assert.equal(run!.model_source, "agent");
  assert.equal(run!.model_reason, "модель агента: agent-model");
});

test("правило claude при движке fake — модель движка по умолчанию, причина про пропуск", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: { ...FAKE_RULES, easy: { engine: "claude", model: "claude-haiku-5-5" } }, escalate_after: 2 });
  s.mk("SPR-1-A-ONE", "easy");
  await runWorker(s.opts());
  const [run] = s.runs("SPR-1-A-ONE");
  assert.equal(run!.model, undefined);
  assert.equal(s.jobs[0]!.model, undefined);
  assert.equal(run!.model_source, "engine_default");
  assert.equal(run!.complexity, undefined);
  assert.equal(run!.model_reason, "модель движка fake по умолчанию: общее правило для claude пропущено: движок запуска fake");
  const note = s.journal("SPR-1-A-ONE").find((e) => e.text.startsWith("модель: "));
  assert.equal(note?.run_id, run!.id);
  assert.ok(note!.text.startsWith("модель: fake по умолчанию — "), note!.text);
});

test("две неудачи подряд на лёгкой — третий запуск на обычной с записью «модель повышена»", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  const id = "SPR-1-A-QUIT";
  s.mk(id, "easy");
  for (let i = 0; i < 2; i++) {
    await runWorker(s.opts());
    assert.equal(getTask(s.db, s.pid, id)!.status, "hold");
    s.board.resume(s.pid, id);
  }
  assert.ok(!s.journal(id).some((e) => e.text.startsWith("модель повышена")));
  await runWorker(s.opts());
  const runs = s.runs(id);
  assert.deepEqual(runs.map((r) => r.model), ["fake-easy", "fake-easy", "fake-normal"]);
  assert.equal(runs[2]!.complexity, "normal");
  assert.equal(runs[2]!.model_reason, "общее правило: обычная → fake-normal (повышено с «лёгкая»)");
  const raised = s.journal(id).filter((e) => e.text.startsWith("модель повышена"));
  assert.equal(raised.length, 1);
  assert.equal(
    raised[0]!.text,
    "модель повышена: лёгкая → обычная (fake-normal), потому что 2 раза подряд не справилась на уровне «лёгкая»: " +
      "завершился, не закрыв задачу, завершился, не закрыв задачу",
  );
  // запись о повышении — до записи о выборе модели третьего запуска
  const j = s.journal(id);
  const iRaise = j.findIndex((e) => e.text.startsWith("модель повышена"));
  const iChoice = j.findIndex((e) => e.run_id === runs[2]!.id);
  assert.ok(iRaise >= 0 && iRaise < iChoice);
});

test("две неудачи на сложной — пауза «ПОВЫШАТЬ НЕКУДА» без запуска; после resume — снова сложная", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  const id = "SPR-1-A-QUIT";
  s.mk(id, "hard");
  for (let i = 0; i < 2; i++) {
    await runWorker(s.opts());
    s.board.resume(s.pid, id);
  }
  assert.equal(s.runs(id).length, 2);
  await runWorker(s.opts());
  const task = getTask(s.db, s.pid, id)!;
  assert.equal(task.status, "hold");
  assert.ok(task.hold_reason!.startsWith("ПОВЫШАТЬ НЕКУДА"), task.hold_reason);
  assert.ok(task.hold_reason!.includes("fake-hard"), task.hold_reason);
  assert.equal(s.runs(id).length, 2);
  assert.equal(s.jobs.length, 2);
  assert.ok(s.lines.includes(`${id} → hold (повышать модель некуда)`), s.lines.join("\n"));

  s.board.resume(s.pid, id);
  await runWorker(s.opts());
  const runs = s.runs(id);
  assert.equal(runs.length, 3);
  assert.equal(runs[2]!.model, "fake-hard");
  assert.equal(runs[2]!.complexity, "hard");
  assert.equal(getTask(s.db, s.pid, id)!.status, "hold");
  assert.ok(!getTask(s.db, s.pid, id)!.hold_reason!.startsWith("ПОВЫШАТЬ НЕКУДА"));
});

test("проверяющий: модель тем же выбором и запись журнала с run_id", async (t) => {
  const s = await setup(t);
  setRouting(s.db, { rules: FAKE_RULES, escalate_after: 2 });
  s.mk("SPR-1-A-ONE", "easy");
  await runWorker(s.opts({ review: true }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");
  await runWorker(s.opts({ review: true, name: "w2" }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  const runs = s.runs("SPR-1-A-ONE");
  assert.deepEqual(runs.map((r) => [r.role, r.model, r.model_source]), [
    ["worker", "fake-easy", "global_rule"],
    ["reviewer", "fake-easy", "global_rule"],
  ]);
  const notes = s.journal("SPR-1-A-ONE").filter((e) => e.text.startsWith("модель: "));
  assert.deepEqual(notes.map((e) => e.run_id), runs.map((r) => r.id));
});
