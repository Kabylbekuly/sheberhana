import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  CreateModelSchema,
  DiscoverTaskResultSchema,
  DiscoverTaskSchema,
  ExpandScopeResultSchema,
  ExpandScopeSchema,
  HealthSchema,
  IdeaSchema,
  IdeaStageSchema,
  ModelSchema,
  PlanSchema,
  PrioritySchema,
  UpdateModelSchema,
  TaskIdSchema,
  TaskSchema,
  TaskStatusSchema,
  engineProvider,
} from "../src/index.ts";

test("провайдер движка antigravity — google, как у gemini", () => {
  assert.equal(engineProvider("antigravity"), "google");
  assert.equal(engineProvider("gemini"), "google");
});

const health = { ok: true, service: "sheberhana", version: "0.0.0", uptimeSec: 1.5, db: { schemaVersion: 1 } };

test("HealthSchema", () => {
  assert.ok(HealthSchema.safeParse(health).success);
  assert.ok(!HealthSchema.safeParse({ ...health, ok: false }).success);
  assert.ok(!HealthSchema.safeParse({ ...health, uptimeSec: -1 }).success);
  assert.ok(!HealthSchema.safeParse({ ...health, db: { schemaVersion: 1.5 } }).success);
});

test("ApiErrorSchema", () => {
  assert.ok(ApiErrorSchema.safeParse({ error: "unauthorized", message: "Нужен токен" }).success);
  assert.ok(!ApiErrorSchema.safeParse({ error: "unauthorized" }).success);
});

test("TaskStatusSchema и PrioritySchema", () => {
  assert.ok(TaskStatusSchema.safeParse("review").success);
  assert.ok(!TaskStatusSchema.safeParse("doing").success);
  assert.ok(PrioritySchema.safeParse("P3").success);
  assert.ok(!PrioritySchema.safeParse("P4").success);
});

test("TaskIdSchema", () => {
  assert.ok(TaskIdSchema.safeParse("SPR-2-SHARED-ADD_BASE_SCHEMAS").success);
  assert.ok(!TaskIdSchema.safeParse("spr-2-shared-add").success);
  assert.ok(!TaskIdSchema.safeParse("SPR-X-SHARED-ADD").success);
});

const task = {
  id: "SPR-1-CORE-ADD_TASK_SHOW",
  project_id: 1,
  returns: 0,
  title: "Показ задачи",
  sprint: 1,
  area: "CORE",
  priority: "P1",
  status: "work",
  branch: "task/SPR-1-CORE-ADD_TASK_SHOW",
  scope: ["kit/"],
  depends_on: [],
  check: "true",
  cost: 0.5,
  tokens: 1000,
  owner: "dev-1",
  created: "2026-11-24 23:02",
  updated: "2026-11-24 23:09",
};

test("TaskSchema", () => {
  assert.ok(TaskSchema.safeParse(task).success);
  assert.ok(!TaskSchema.safeParse({ ...task, status: "doing" }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, id: "bad" }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, created: "2026-11-24" }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, tokens: 1.5 }).success);
  assert.ok(TaskSchema.safeParse({ ...task, status: "draft", max_turns: 30 }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, returns: -1 }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, project_id: undefined }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, returns: undefined }).success);
  assert.ok(!TaskSchema.safeParse({ ...task, max_turns: 1.5 }).success);
});

test("модель: engine, name, tier необязательны; tier — cheap/mid/strong", () => {
  const base = { id: 1, provider: "anthropic", model_id: "m", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 };
  assert.ok(ModelSchema.safeParse(base).success);
  assert.ok(ModelSchema.safeParse({ ...base, engine: "claude", name: "Opus", tier: "strong" }).success);
  assert.ok(ModelSchema.safeParse({ ...base, tier: null }).success);
  assert.ok(!ModelSchema.safeParse({ ...base, tier: "huge" }).success);
  const create = { provider: "p", model_id: "m", connection: "cli" };
  assert.ok(CreateModelSchema.safeParse(create).success);
  assert.ok(CreateModelSchema.safeParse({ ...create, engine: "codex", name: "X", tier: "mid" }).success);
  assert.ok(!CreateModelSchema.safeParse({ ...create, name: " " }).success);
  assert.ok(UpdateModelSchema.safeParse({ name: "X", tier: null }).success);
  assert.ok(!UpdateModelSchema.safeParse({ engine: "codex" }).success);
  assert.ok(!UpdateModelSchema.safeParse({ tier: "huge" }).success);
});

test("IdeaSchema: этапы, ключ orchestra:/plan:, waiting и связи; PlanSchema.done необязателен", () => {
  assert.deepEqual(IdeaStageSchema.options, ["discuss", "summary", "plan", "tasks", "done", "failed", "stopped"]);
  const idea = {
    key: "orchestra:5",
    project_id: 1,
    project_name: "sheberhana",
    title: "Идея",
    stage: "failed",
    waiting: { kind: "failed", text: "сбой" },
    last: { author: "pm", text: "мнение" },
    outcome: "Делать",
    roles: [{ key: "pm", title: "Продакт" }],
    cost_total: 1.5,
    tasks_total: 0,
    tasks_merged: 0,
    links: { chat: 5, orchestra: 6, plan: null, main_task: null },
    updated: "2026-11-28 10:00:00",
  };
  assert.ok(IdeaSchema.safeParse(idea).success);
  assert.ok(IdeaSchema.safeParse({ ...idea, key: "plan:12", waiting: null, last: null, outcome: null }).success);
  assert.ok(!IdeaSchema.safeParse({ ...idea, key: "chat:5" }).success);
  assert.ok(!IdeaSchema.safeParse({ ...idea, waiting: { kind: "paused", text: "" } }).success);
  const plan = {
    id: 1, project_id: 1, goal: "g", kind: "tasks", status: "approved", engine: "e", max_turns: 10, run_id: null,
    summary: "", questions: "", error: "", file_errors: [], created: "2026-11-28 10:00:00", updated: "2026-11-28 10:00:00",
  };
  assert.ok(PlanSchema.safeParse(plan).success);
  assert.equal(PlanSchema.parse({ ...plan, done: true }).done, true);
  assert.ok(!PlanSchema.safeParse({ ...plan, done: false }).success);
});

test("ExpandScopeSchema, ExpandScopeResultSchema, DiscoverTaskSchema, DiscoverTaskResultSchema", () => {
  assert.deepEqual(ExpandScopeSchema.parse({ path: " src/index.ts ", reason: " экспорт типа " }), {
    path: "src/index.ts",
    reason: "экспорт типа",
  });
  assert.ok(!ExpandScopeSchema.safeParse({ path: " ", reason: "ок" }).success);
  assert.ok(!ExpandScopeSchema.safeParse({ path: "a.ts", reason: "" }).success);
  assert.ok(ExpandScopeResultSchema.safeParse({ ok: true, path: "a.ts", task, message: "ok" }).success);
  assert.ok(!ExpandScopeResultSchema.safeParse({ ok: false, path: "a.ts", task, message: "no" }).success);

  assert.deepEqual(DiscoverTaskSchema.parse({ title: " Починить баг " }), {
    title: "Починить баг",
    scope: [],
  });
  assert.ok(
    DiscoverTaskSchema.safeParse({
      title: "Баг",
      scope: ["src/a.ts"],
      body: "Описание",
      priority: "P1",
      area: "SERVER",
    }).success,
  );
  assert.ok(!DiscoverTaskSchema.safeParse({ title: "  " }).success);
  assert.ok(!DiscoverTaskSchema.safeParse({ title: "Баг", area: "server" }).success);
  assert.ok(
    DiscoverTaskResultSchema.safeParse({
      ok: true,
      task,
      source_task_id: "SPR-1-CORE-ADD_TASK_SHOW",
      message: "создана",
    }).success,
  );
});
