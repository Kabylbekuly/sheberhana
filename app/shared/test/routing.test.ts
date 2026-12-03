import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPLEXITY_LABEL,
  COMPLEXITY_ORDER,
  ComplexityEstimateRequestSchema,
  ComplexityEstimateSchema,
  ComplexitySchema,
  ComplexityUsageRowSchema,
  ComplexityUsageSchema,
  CreateTaskSchema,
  DEFAULT_ROUTING,
  EMPTY_PROJECT_ROUTING,
  EffectiveRoutingSchema,
  MODEL_PRECEDENCE,
  MODEL_SOURCE_LABEL,
  ModelSourceSchema,
  ProjectRoutingSchema,
  ProjectRoutingViewSchema,
  RoutingRuleSchema,
  RoutingRulesSchema,
  RoutingSettingsSchema,
  RuleFromSchema,
  RunSchema,
  TaskEventKindSchema,
  TaskSchema,
  UpdateTaskSchema,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success, JSON.stringify(v));
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success, JSON.stringify(v));

const task = {
  id: "SPR-9-SHARED-X",
  project_id: 1,
  title: "t",
  sprint: 9,
  area: "SHARED",
  priority: "P0",
  status: "new",
  branch: "task/SPR-9-SHARED-X",
  scope: [],
  depends_on: [],
  check: "",
  cost: 0,
  tokens: 0,
  returns: 0,
  created: "2026-11-25 18:00",
  updated: "2026-11-25 18:00",
};

const run = {
  id: 1,
  project_id: 1,
  task_id: "SPR-9-SHARED-X",
  agent: "dev-1",
  role: "worker",
  engine: "claude",
  started: "2026-11-25 18:00:00",
  status: "ok",
  exit_code: 0,
  seconds: 10,
};

const rule = { engine: "claude", model: "claude-opus-5-5" };

test("ComplexitySchema и константы", () => {
  ok(ComplexitySchema, "easy");
  ok(ComplexitySchema, "hard");
  bad(ComplexitySchema, "medium");
  assert.deepEqual(COMPLEXITY_ORDER, ["easy", "normal", "hard"]);
  assert.deepEqual(COMPLEXITY_LABEL, { easy: "лёгкая", normal: "обычная", hard: "сложная" });
});

test("ModelSource: порядок и подписи", () => {
  assert.deepEqual(MODEL_PRECEDENCE, ["agent", "task", "project_rule", "global_rule", "engine_default"]);
  assert.deepEqual(ModelSourceSchema.options, MODEL_PRECEDENCE);
  for (const s of MODEL_PRECEDENCE) ok(ModelSourceSchema, s);
  bad(ModelSourceSchema, "project");
  assert.equal(MODEL_SOURCE_LABEL.agent, "модель агента");
  assert.equal(MODEL_SOURCE_LABEL.task, "модель задачи");
  assert.equal(MODEL_SOURCE_LABEL.project_rule, "правило проекта");
  assert.equal(MODEL_SOURCE_LABEL.global_rule, "общее правило");
  assert.equal(MODEL_SOURCE_LABEL.engine_default, "модель движка по умолчанию");
});

test("TaskSchema: сложность необязательна", () => {
  ok(TaskSchema, task);
  ok(TaskSchema, { ...task, complexity: "hard", complexity_auto: true });
  bad(TaskSchema, { ...task, complexity: "medium" });
  bad(TaskSchema, { ...task, complexity_auto: "yes" });
  assert.equal(new Set(TaskEventKindSchema.options).size, TaskEventKindSchema.options.length);
});

test("Create/UpdateTask: complexity", () => {
  const c = { id: "SPR-9-SHARED-X", title: "t" };
  ok(CreateTaskSchema, c);
  ok(CreateTaskSchema, { ...c, complexity: "easy" });
  bad(CreateTaskSchema, { ...c, complexity: null });
  ok(UpdateTaskSchema, {});
  ok(UpdateTaskSchema, { complexity: "normal" });
  ok(UpdateTaskSchema, { complexity: null });
  bad(UpdateTaskSchema, { complexity: "x" });
});

test("RunSchema: новые поля необязательны", () => {
  ok(RunSchema, run);
  ok(RunSchema, {
    ...run,
    complexity: "hard",
    model_source: "project_rule",
    model_reason: "правило проекта: сложная → claude-opus-5-5",
  });
  bad(RunSchema, { ...run, model_source: "rule" });
  bad(RunSchema, { ...run, complexity: "x" });
});

test("RoutingRule/Rules/Settings", () => {
  ok(RoutingRuleSchema, rule);
  assert.deepEqual(RoutingRuleSchema.parse({ engine: " claude ", model: " m " }), { engine: "claude", model: "m" });
  bad(RoutingRuleSchema, { engine: "  ", model: "m" });
  bad(RoutingRuleSchema, { engine: "claude" });
  ok(RoutingRulesSchema, { easy: null, normal: rule, hard: null });
  bad(RoutingRulesSchema, { easy: null, normal: rule });
  ok(RoutingSettingsSchema, DEFAULT_ROUTING);
  assert.equal(DEFAULT_ROUTING.rules.easy?.model, "claude-haiku-5-5");
  assert.equal(DEFAULT_ROUTING.rules.normal?.model, "claude-sonnet-5-5");
  assert.equal(DEFAULT_ROUTING.rules.hard?.model, "claude-opus-5-5");
  assert.equal(DEFAULT_ROUTING.escalate_after, 2);
  bad(RoutingSettingsSchema, { ...DEFAULT_ROUTING, escalate_after: 0 });
  bad(RoutingSettingsSchema, { ...DEFAULT_ROUTING, escalate_after: 11 });
  bad(RoutingSettingsSchema, { ...DEFAULT_ROUTING, escalate_after: null });
});

test("ProjectRouting и EffectiveRouting", () => {
  ok(ProjectRoutingSchema, EMPTY_PROJECT_ROUTING);
  ok(ProjectRoutingSchema, { rules: { easy: rule, normal: null, hard: null }, escalate_after: 3 });
  bad(ProjectRoutingSchema, { ...EMPTY_PROJECT_ROUTING, escalate_after: 1.5 });
  ok(RuleFromSchema, "none");
  bad(RuleFromSchema, "agent");
  const effective = {
    rules: {
      easy: { rule, from: "project" },
      normal: { rule: null, from: "none" },
      hard: { rule, from: "global" },
    },
    escalate_after: 2,
    escalate_from: "global",
  };
  ok(EffectiveRoutingSchema, effective);
  bad(EffectiveRoutingSchema, { ...effective, escalate_from: "none" });
  ok(ProjectRoutingViewSchema, { project_id: 1, override: EMPTY_PROJECT_ROUTING, effective });
  bad(ProjectRoutingViewSchema, { project_id: 1, override: EMPTY_PROJECT_ROUTING });
});

test("оценка сложности", () => {
  ok(ComplexityEstimateRequestSchema, { title: "t" });
  ok(ComplexityEstimateRequestSchema, { title: "t", body: "b", scope: ["a"], depends_on: ["SPR-1-X-Y"] });
  bad(ComplexityEstimateRequestSchema, { body: "b" });
  ok(ComplexityEstimateSchema, { level: "easy", reason: "мелкая правка" });
  bad(ComplexityEstimateSchema, { level: "easy" });
});

test("отчёт по сложности", () => {
  const row = {
    level: "hard",
    tasks: 3,
    closed_tasks: 2,
    first_try_tasks: 1,
    first_try_share: 0.5,
    escalated_tasks: 1,
    runs: 5,
    tokens: 1000,
    cost_usd: 1.5,
  };
  ok(ComplexityUsageRowSchema, row);
  ok(ComplexityUsageRowSchema, { ...row, first_try_share: null });
  bad(ComplexityUsageRowSchema, { ...row, first_try_share: 1.5 });
  bad(ComplexityUsageRowSchema, { ...row, tasks: -1 });
  bad(ComplexityUsageRowSchema, { ...row, cost_usd: -1 });
  const strong = { engine: "claude", model: "claude-opus-5-5", actual_cost_usd: 2, cost_usd: 5, note: "" };
  ok(ComplexityUsageSchema, { rows: [row], strong });
  ok(ComplexityUsageSchema, { rows: [], strong: { engine: null, model: null, actual_cost_usd: 0, cost_usd: null, note: "нет цены" } });
  bad(ComplexityUsageSchema, { rows: [], strong: { ...strong, actual_cost_usd: -1 } });
  bad(ComplexityUsageSchema, { rows: [] });
});
