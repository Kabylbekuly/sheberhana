import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema, PlanIssueSchema, PlanSchema, QuickTaskSchema, SWARM_ASSEMBLE_SUFFIX, TaskDetailSchema } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { getPlan, insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { SWARM_MAX_CHAIN, overlapPaths, swarmIssues } from "../src/planning/checks.ts";
import type { PlanCheckTask } from "../src/planning/checks.ts";
import { quickTaskPrompt, swarmBlock } from "../src/planning/prompt.ts";
import { activeSwarmPlans, setPlanApproved, setPlanParallel, setSwarmFinished, swarmInfo, withSwarmFields } from "../src/planning/swarm-store.ts";
import { assembleId, assembleTask, swarmStats } from "../src/runner/swarm.ts";
import { isAssembleTask } from "../src/runner/worker.ts";

const t = (id: string, scope: string[], depends_on: string[] = []): PlanCheckTask => ({ id, scope, depends_on, body: "" });
const S = SWARM_ASSEMBLE_SUFFIX;

test("overlapPaths: только пересекающиеся пути, `**` — по общему началу", () => {
  assert.deepEqual(overlapPaths(["web/a/**", "x.ts"], ["web/a/b.tsx", "y.ts"]), ["web/a/** ↔ web/a/b.tsx"]);
  assert.deepEqual(overlapPaths(["a.ts"], ["a.ts"]), ["a.ts"]);
  assert.deepEqual(overlapPaths(["web/a/**"], ["web/ab.tsx"]), []);
  assert.deepEqual(overlapPaths(["-"], ["x"]), []);
  assert.deepEqual(overlapPaths([], ["x"]), []);
});

test("swarmIssues: части с разными файлами после контракта — без ошибок", () => {
  const subs = [t("C", ["shared/x.ts"]), t("P1", ["web/a.tsx", "shared/x.ts"], ["C"]), t("P2", ["web/b.tsx"], ["C"]), t("P3", ["-"], ["C"])];
  assert.deepEqual(swarmIssues(subs, S), []);
  assert.deepEqual(swarmIssues([], S), []);
});

test("swarmIssues: пересечение scope не связанных частей — ошибка с путями", () => {
  const issues = swarmIssues([t("C", ["shared/x.ts"]), t("P2", ["web/**"], ["C"]), t("P1", ["web/a.tsx"], ["C"])], S);
  assert.equal(issues.length, 1);
  const i = PlanIssueSchema.parse(issues[0]);
  assert.equal(i.kind, "scope_overlap");
  assert.equal(i.level, "error");
  assert.deepEqual(i.task_ids, ["P1", "P2"]);
  assert.match(i.text, /web\/a\.tsx ↔ web\/\*\*/);
});

test("swarmIssues: цепочка длиннее двух — одна ошибка на цепочку, в порядке работы", () => {
  assert.equal(SWARM_MAX_CHAIN, 2);
  const issues = swarmIssues([t("C", ["c"]), t("A", ["a"], ["C"]), t("B", ["b"], ["A"]), t("D", ["d"], ["B"]), t("E", ["e"], ["C"])], S);
  assert.deepEqual(issues.map((i) => i.kind), ["chain_too_long"]);
  assert.deepEqual(issues[0]!.task_ids, ["D", "B", "A", "C"]);
  assert.match(issues[0]!.text, /C → A → B → D/);
  // цикл — не цепочка (его показывает planIssues)
  assert.deepEqual(swarmIssues([t("A", ["a"], ["B"]), t("B", ["b"], ["A"])], S), []);
});

test("swarmIssues: сборочная подзадача сервиса не проверяется", () => {
  const subs = [t("M_C", ["x"]), t("M_P", ["y"], ["M_C"]), t(`M${S}`, ["x", "y"], ["M_C", "M_P"])];
  assert.deepEqual(swarmIssues(subs, S), []);
});

test("prompt: правила роя только при parallel > 1", () => {
  const project = insertProject(openDb(":memory:"), CreateProjectSchema.parse({ name: "p", path: "/p", check: "npm test" }), "2026-11-27 10:00");
  const base = { text: "страница", project, planDir: "/plan", sprint: 3 };
  assert.doesNotMatch(quickTaskPrompt(base), /РОЙ/);
  assert.doesNotMatch(quickTaskPrompt({ ...base, parallel: 1 }), /РОЙ/);
  const p = quickTaskPrompt({ ...base, parallel: 4 });
  assert.ok(p.includes(swarmBlock(4, project.append_only)));
  assert.match(p, /не больше 4 частей/);
  assert.match(p, /сборочную подзадачу .* НЕ пиши/);
});

test("схемы: parallel 1–5 у быстрой задачи, новые поля плана необязательны", () => {
  assert.ok(QuickTaskSchema.safeParse({ text: "x" }).success);
  assert.ok(QuickTaskSchema.safeParse({ text: "x", parallel: 5 }).success);
  assert.ok(!QuickTaskSchema.safeParse({ text: "x", parallel: 6 }).success);
  assert.ok(!QuickTaskSchema.safeParse({ text: "x", parallel: 0 }).success);
});

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), "2026-11-27 10:00");
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-11-27 10:00" });
  const planId = insertPlan(db, { project_id: p.id, goal: "цель", kind: "task", engine: "claude", max_turns: 10, created: "2026-11-27 10:00:00" }).id;
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}.ts`], ...extra }), { planId });
  return { db, pid: p.id, board, planId, mk };
}

test("board.closeParent: только когда все подзадачи закрыты и влиты; merged — от последней", () => {
  const s = setup();
  s.mk("SPR-1-A-MAIN");
  s.mk("SPR-1-A-ONE", { parent_id: "SPR-1-A-MAIN" });
  s.mk("SPR-1-A-TWO", { parent_id: "SPR-1-A-MAIN" });
  s.mk("SPR-1-A-LONE");
  assert.throws(() => s.board.closeParent(s.pid, "SPR-1-A-LONE", "x"), (e: unknown) => e instanceof BoardError && /подзадач нет/.test(e.message));
  assert.throws(() => s.board.closeParent(s.pid, "SPR-1-A-MAIN", "x"), /не влиты подзадачи — SPR-1-A-ONE \(new\), SPR-1-A-TWO \(new\)/);
  updateTask(s.db, s.pid, "SPR-1-A-ONE", { status: "done", merged: "aaa", updated: "2026-11-27 10:01" });
  updateTask(s.db, s.pid, "SPR-1-A-TWO", { status: "done", updated: "2026-11-27 10:02" });
  assert.throws(() => s.board.closeParent(s.pid, "SPR-1-A-MAIN", "x"), /SPR-1-A-TWO \(done\)/);
  updateTask(s.db, s.pid, "SPR-1-A-TWO", { merged: "bbb", updated: "2026-11-27 10:02" });
  const closed = s.board.closeParent(s.pid, "SPR-1-A-MAIN", "закрыта сама");
  assert.equal(closed.status, "done");
  assert.equal(closed.merged, "bbb");
  // повторный вызов — уже не new
  assert.throws(() => s.board.closeParent(s.pid, "SPR-1-A-MAIN", "x"), /не в new/);
});

test("сборочная подзадача: ID, зависимости, общий scope, критерии; полная проверка", () => {
  const s = setup();
  const main = s.mk("SPR-1-A-MAIN", { priority: "P1" });
  const one = s.mk("SPR-1-A-ONE", { parent_id: main.id });
  const two = s.mk("SPR-1-A-TWO", { parent_id: main.id, scope: ["-"] });
  const data = assembleTask(main, [one, two]);
  assert.equal(data.id, assembleId(main.id));
  assert.equal(data.id, `SPR-1-A-MAIN${SWARM_ASSEMBLE_SUFFIX}`);
  assert.ok(CreateTaskSchema.safeParse(data).success);
  assert.deepEqual(data.depends_on, [one.id, two.id]);
  assert.deepEqual(data.scope, ["src/SPR-1-A-ONE.ts"]);
  assert.equal(data.parent_id, main.id);
  assert.equal(data.priority, "P1");
  assert.match(data.body!, /## Критерии готовности\n- \[ \] полная проверка проекта проходит/);
  const created = s.board.create(s.pid, data, { planId: s.planId });
  assert.ok(isAssembleTask(created));
  assert.ok(!isAssembleTask(one));
  assert.ok(!isAssembleTask({ id: created.id }), "без parent — не сборка");
});

test("swarmStats: только у главной роя; старые и обычные планы — без метрик", () => {
  const s = setup();
  const main = s.mk("SPR-1-A-MAIN");
  s.mk("SPR-1-A-ONE", { parent_id: main.id });
  s.mk("SPR-1-A-TWO", { parent_id: main.id });
  // обычная быстрая задача (parallel 1) — метрик нет
  assert.equal(swarmStats(s.db, main), undefined);
  setPlanParallel(s.db, s.planId, 3);
  assert.equal(swarmStats(s.db, main), undefined, "не утверждён — метрик нет");
  setPlanApproved(s.db, s.planId, "2026-11-27 10:00:00");
  setPlanApproved(s.db, s.planId, "2026-11-27 11:00:00");
  assert.deepEqual(activeSwarmPlans(s.db), [], "план ещё не в состоянии approved");
  s.db.prepare("UPDATE plans SET status = 'approved' WHERE id = ?").run(s.planId);
  assert.equal(swarmInfo(s.db, s.planId).approved_at, "2026-11-27 10:00:00", "повторное утверждение время не меняет");
  assert.deepEqual(activeSwarmPlans(s.db).map((p) => p.id), [s.planId]);

  const empty = swarmStats(s.db, main, "2026-11-27 10:00:30")!;
  assert.deepEqual(empty, {
    plan_id: s.planId,
    parallel: 3,
    started: "2026-11-27 10:00:00",
    finished: null,
    wall_seconds: 30,
    agent_seconds: 0,
    runs: 0,
    subtasks_total: 2,
    subtasks_merged: 0,
  });
  const run = (task: string, seconds: number) =>
    s.db
      .prepare("INSERT INTO runs (project_id, task_id, agent, role, engine, started, finished, status, seconds) VALUES (?, ?, 'w', 'worker', 'fake', ?, ?, 'ok', ?)")
      .run(s.pid, task, "2026-11-27 10:00:01", "2026-11-27 10:01:00", seconds);
  run("SPR-1-A-ONE", 40);
  run("SPR-1-A-TWO", 50);
  run("SPR-1-A-MAIN", 7); // запуски самой главной не считаются
  updateTask(s.db, s.pid, "SPR-1-A-ONE", { status: "done", merged: "a", updated: "2026-11-27 10:02" });
  setSwarmFinished(s.db, s.planId, "2026-11-27 10:01:00");
  setSwarmFinished(s.db, s.planId, "2026-11-27 12:00:00");
  const m = swarmStats(s.db, getTask(s.db, s.pid, main.id)!, "2026-11-27 13:00:00")!;
  assert.equal(m.finished, "2026-11-27 10:01:00");
  assert.equal(m.wall_seconds, 60);
  assert.equal(m.agent_seconds, 90);
  assert.equal(m.runs, 2);
  assert.equal(m.subtasks_merged, 1);
  assert.ok(TaskDetailSchema.shape.swarm.safeParse(m).success);
  assert.deepEqual(activeSwarmPlans(s.db), [], "рой закончен");
  // у подзадачи метрик нет
  assert.equal(swarmStats(s.db, getTask(s.db, s.pid, "SPR-1-A-ONE")!), undefined);
  const plan = withSwarmFields(s.db, getPlan(s.db, s.planId)!);
  assert.equal(PlanSchema.parse(plan).parallel, 3);
  assert.equal(plan.swarm_finished, "2026-11-27 10:01:00");
});

test("миграция plan_swarm: старые планы читаются как обычные (parallel 1, без утверждения)", () => {
  const version = MIGRATIONS.findIndex((m) => m.name === "plan_swarm") + 1;
  assert.ok(version > 1);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, version - 1));
  db.prepare("INSERT INTO projects (name, path, check_cmd, created) VALUES (?, ?, ?, ?)").run("old", "/old", "npm test", "2026-11-27 10:00");
  db.prepare("INSERT INTO plans (project_id, goal, status, engine, max_turns, created, updated, kind) VALUES (1, 'g', 'approved', 'claude', 10, ?, ?, 'task')").run(
    "2026-11-27 10:00:00",
    "2026-11-27 10:00:00",
  );
  assert.deepEqual(migrate(db), { from: version - 1, to: MIGRATIONS.length });
  const plan = getPlan(db, 1)!;
  assert.equal(plan.status, "approved");
  assert.deepEqual(swarmInfo(db, 1), { parallel: 1, approved_at: null, swarm_finished: null });
  const view = withSwarmFields(db, plan);
  assert.equal(view.parallel, undefined);
  assert.equal(view.approved_at, undefined);
  assert.deepEqual(activeSwarmPlans(db), []);
  db.close();
});
