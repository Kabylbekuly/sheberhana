import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreatePlanSchema,
  PLAN_STATUS_LABEL,
  PlanApproveResultSchema,
  PlanDetailSchema,
  PlanDiscardResultSchema,
  PlanFileErrorSchema,
  PlanIssueKindSchema,
  PlanIssueSchema,
  PlanKindSchema,
  PlanListItemSchema,
  PlanSchema,
  PlanStatusSchema,
  ServerEventSchema,
  TaskSchema,
} from "../src/index.ts";
import type { Plan, PlanStatus, Task } from "../src/index.ts";
import { MAX_RUNNING_PLANS, PlanParallelismSchema, QuickTaskSchema, QuickTaskViewSchema } from "../src/plan.ts";

const S0 = "2026-11-25 10:00:00";

const plan: Plan = {
  id: 1,
  project_id: 2,
  goal: "Сделать планы",
  kind: "tasks",
  status: "ready",
  engine: "claude",
  model: "claude-opus-5-5",
  max_turns: 100,
  run_id: 5,
  summary: "итог",
  questions: "",
  error: "",
  file_errors: [{ file: "SPR-1-A-X.md", text: "нет поля title" }],
  created: S0,
  updated: S0,
};

const task: Task = {
  id: "SPR-11-SHARED-X",
  project_id: 2,
  title: "t",
  sprint: 11,
  area: "SHARED",
  priority: "P0",
  status: "draft",
  branch: "task/SPR-11-SHARED-X",
  scope: ["a.ts"],
  depends_on: [],
  check: "",
  cost: 0,
  tokens: 0,
  returns: 0,
  created: "2026-11-25 10:00",
  updated: "2026-11-25 10:00",
};

const run = {
  id: 5,
  project_id: 2,
  task_id: null,
  agent: "lead",
  role: "lead",
  engine: "claude",
  started: S0,
  status: "running",
  exit_code: null,
  seconds: 0,
};

const usage = {
  run_id: 5,
  status: "ok",
  turns: 3,
  input: 10,
  output: 20,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.1,
  model: "claude-opus-5-5",
};

test("PlanStatusSchema и подписи: шесть состояний", () => {
  const all: PlanStatus[] = ["running", "ready", "approved", "discarded", "failed", "stopped"];
  assert.deepEqual(PlanStatusSchema.options, all);
  assert.deepEqual(PLAN_STATUS_LABEL, {
    running: "идёт планирование",
    ready: "ждёт утверждения",
    approved: "утверждён",
    discarded: "отклонён",
    failed: "не удалось",
    stopped: "остановлен",
  });
  assert.equal(PlanStatusSchema.safeParse("draft").success, false);
});

test("PlanFileErrorSchema", () => {
  assert.ok(PlanFileErrorSchema.safeParse({ file: "a.md", text: "x" }).success);
  assert.equal(PlanFileErrorSchema.safeParse({ file: "a.md" }).success, false);
});

test("PlanSchema: верный план, без model, неверные поля", () => {
  assert.deepEqual(PlanSchema.parse(plan), plan);
  const { model: _m, ...noModel } = plan;
  assert.ok(PlanSchema.safeParse({ ...noModel, run_id: null, file_errors: [] }).success);
  assert.equal(PlanSchema.safeParse({ ...plan, status: "draft" }).success, false);
  assert.equal(PlanSchema.safeParse({ ...plan, created: "2026-11-25 10:00" }).success, false);
  assert.equal(PlanSchema.safeParse({ ...plan, run_id: undefined }).success, false);
  assert.equal(PlanSchema.safeParse({ ...plan, file_errors: [{ file: 1 }] }).success, false);
});

test("PlanSchema: kind обязателен — tasks, kb_draft, task или kb_fill", () => {
  assert.deepEqual(PlanKindSchema.options, ["tasks", "kb_draft", "task", "kb_fill"]);
  assert.equal(PlanSchema.parse({ ...plan, kind: "kb_draft" }).kind, "kb_draft");
  assert.equal(PlanSchema.parse({ ...plan, kind: "task" }).kind, "task");
  assert.equal(PlanSchema.parse({ ...plan, kind: "kb_fill" }).kind, "kb_fill");
  const { kind: _k, ...noKind } = plan;
  assert.equal(PlanSchema.safeParse(noKind).success, false);
  assert.equal(PlanSchema.safeParse({ ...plan, kind: "other" }).success, false);
});

test("PlanSchema: budget_usd и fill необязательны; у старого плана их нет", () => {
  assert.equal("budget_usd" in PlanSchema.parse(plan), false);
  assert.equal("fill" in PlanSchema.parse(plan), false);
  const fill = [{ key: "api", role: "backend", status: "done", run_id: 3, cost_usd: 0.5, proposals: 1, error: "" }];
  const p = PlanSchema.parse({ ...plan, kind: "kb_fill", budget_usd: 2, fill });
  assert.equal(p.budget_usd, 2);
  assert.deepEqual(p.fill, fill);
  assert.equal(PlanSchema.safeParse({ ...plan, budget_usd: 0 }).success, false);
  assert.equal(PlanSchema.safeParse({ ...plan, fill: [{ ...fill[0], key: "нет" }] }).success, false);
  assert.equal(PlanSchema.safeParse({ ...plan, fill: [{ ...fill[0], status: "weird" }] }).success, false);
});

test("CreatePlanSchema: цель обрезается, границы max_turns", () => {
  assert.deepEqual(CreatePlanSchema.parse({ goal: "  цель  " }), { goal: "цель" });
  assert.ok(CreatePlanSchema.safeParse({ goal: "x", engine: "claude", model: "m", max_turns: 10 }).success);
  assert.ok(CreatePlanSchema.safeParse({ goal: "x", max_turns: 400 }).success);
  assert.equal(CreatePlanSchema.safeParse({ goal: "   " }).success, false);
  assert.equal(CreatePlanSchema.safeParse({ goal: "x".repeat(20001) }).success, false);
  assert.equal(CreatePlanSchema.safeParse({ goal: "x", max_turns: 9 }).success, false);
  assert.equal(CreatePlanSchema.safeParse({ goal: "x", max_turns: 401 }).success, false);
  assert.equal(CreatePlanSchema.safeParse({ goal: "x", max_turns: 10.5 }).success, false);
  assert.equal(CreatePlanSchema.safeParse({ goal: "x", engine: "" }).success, false);
  assert.equal(CreatePlanSchema.safeParse({ goal: "x", model: "" }).success, false);
});

test("PlanIssueSchema", () => {
  assert.deepEqual(PlanIssueKindSchema.options, ["scope_overlap", "missing_dep", "cycle", "no_scope", "no_criteria", "chain_too_long"]);
  const issue = { kind: "cycle", level: "error", task_ids: ["A", "B"], text: "цикл" };
  assert.ok(PlanIssueSchema.safeParse(issue).success);
  assert.ok(PlanIssueSchema.safeParse({ ...issue, level: "warning" }).success);
  assert.equal(PlanIssueSchema.safeParse({ ...issue, task_ids: [] }).success, false);
  assert.equal(PlanIssueSchema.safeParse({ ...issue, level: "info" }).success, false);
  assert.equal(PlanIssueSchema.safeParse({ ...issue, kind: "other" }).success, false);
});

test("PlanListItemSchema и PlanDetailSchema", () => {
  const item = { ...plan, tasks_total: 3, tasks_draft: 2, run, usage };
  assert.ok(PlanListItemSchema.safeParse(item).success);
  assert.ok(PlanListItemSchema.safeParse({ ...item, run: null, usage: null }).success);
  assert.equal(PlanListItemSchema.safeParse({ ...item, tasks_total: -1 }).success, false);
  assert.equal(PlanListItemSchema.safeParse({ ...plan, tasks_total: 0, tasks_draft: 0 }).success, false);

  const issue = { kind: "no_scope", level: "warning", task_ids: [task.id], text: "нет scope" };
  const detail = { ...item, tasks: [{ ...task, plan_id: 1 }], issues: [issue] };
  assert.ok(PlanDetailSchema.safeParse(detail).success);
  assert.equal(PlanDetailSchema.safeParse({ ...detail, issues: undefined }).success, false);
  assert.equal(PlanDetailSchema.safeParse({ ...detail, tasks: [{ ...task, id: "bad" }] }).success, false);
});

test("QuickTaskSchema: текст обрезается, 1–5000 знаков", () => {
  assert.deepEqual(QuickTaskSchema.parse({ text: "  две\nстроки  " }), { text: "две\nстроки" });
  assert.ok(QuickTaskSchema.safeParse({ text: "x", engine: "claude", model: "m" }).success);
  assert.ok(QuickTaskSchema.safeParse({ text: "x".repeat(5000) }).success);
  assert.equal(QuickTaskSchema.safeParse({ text: "x".repeat(5001) }).success, false);
  assert.equal(QuickTaskSchema.safeParse({ text: "   " }).success, false);
  assert.equal(QuickTaskSchema.safeParse({}).success, false);
  assert.equal(QuickTaskSchema.safeParse({ text: "x", engine: "" }).success, false);
});

test("PlanDetailSchema: quick — было и стало у быстрой задачи", () => {
  const item = { ...plan, kind: "task", tasks_total: 2, tasks_draft: 2, run: null, usage: null };
  const main = { ...task, plan_id: 1, children: { total: 1, done: 0 }, body: "## Цель\nглавная" };
  const sub = { ...task, id: "SPR-11-SHARED-Y", plan_id: 1, parent_id: task.id, body: "## Цель\nчасть" };
  const quick = { text: "сделай X", main, subtasks: [sub] };
  assert.ok(QuickTaskViewSchema.safeParse(quick).success);
  assert.ok(QuickTaskViewSchema.safeParse({ text: "x", main: null, subtasks: [] }).success);
  assert.equal(QuickTaskViewSchema.safeParse({ ...quick, main: { ...task } }).success, false);
  const detail = { ...item, tasks: [main, sub], issues: [] };
  assert.ok(PlanDetailSchema.safeParse(detail).success);
  assert.deepEqual(PlanDetailSchema.parse({ ...detail, quick }).quick?.subtasks.map((t) => t.parent_id), [task.id]);
});

test("PlanApproveResultSchema и PlanDiscardResultSchema", () => {
  const approved = { ...plan, status: "approved" };
  assert.ok(
    PlanApproveResultSchema.safeParse({ plan: approved, published: ["A"], left: [{ id: "B", text: "ошибка" }] }).success,
  );
  assert.equal(PlanApproveResultSchema.safeParse({ plan: approved, published: ["A"], left: ["B"] }).success, false);
  assert.ok(PlanDiscardResultSchema.safeParse({ plan: { ...plan, status: "discarded" }, deleted: [] }).success);
  assert.equal(PlanDiscardResultSchema.safeParse({ plan, deleted: [1] }).success, false);
});

test("событие plan.changed проходит ServerEventSchema", () => {
  const ev = ServerEventSchema.parse({ type: "plan.changed", project_id: 2, plan });
  assert.equal(ev.type, "plan.changed");
  if (ev.type === "plan.changed") assert.deepEqual(ev.plan, plan);
  assert.equal(ServerEventSchema.safeParse({ type: "plan.changed", plan }).success, false);
  assert.equal(ServerEventSchema.safeParse({ type: "plan.changed", project_id: 2, plan: { ...plan, status: "x" } }).success, false);
});

test("PlanParallelismSchema: critical_path/critical_minutes необязательны; MAX_RUNNING_PLANS = 3", () => {
  const old = { width: 3, levels: 2, text: "параллельно: до 3 задач, уровней: 2" };
  assert.deepEqual(PlanParallelismSchema.parse(old), old);
  const full = { ...old, critical_path: 4, critical_minutes: 35 };
  assert.deepEqual(PlanParallelismSchema.parse(full), full);
  assert.equal(PlanParallelismSchema.safeParse({ ...old, critical_path: -1 }).success, false);
  assert.equal(PlanParallelismSchema.safeParse({ ...old, critical_minutes: 1.5 }).success, false);
  assert.equal(MAX_RUNNING_PLANS, 3);
});

test("TaskSchema: plan_id необязателен и целый", () => {
  assert.ok(!("plan_id" in TaskSchema.parse(task)));
  assert.equal(TaskSchema.parse({ ...task, plan_id: 7 }).plan_id, 7);
  assert.equal(TaskSchema.safeParse({ ...task, plan_id: 1.5 }).success, false);
  assert.equal(TaskSchema.safeParse({ ...task, plan_id: "1" }).success, false);
});
