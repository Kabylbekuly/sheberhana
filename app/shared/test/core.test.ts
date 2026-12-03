import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentSchema,
  AnswerTaskSchema,
  ApproveSchema,
  AttentionItemSchema,
  AttentionKindSchema,
  QUESTION_OPTIONS_MAX,
  CheckResultSchema,
  CreateProjectSchema,
  CreateTaskSchema,
  DoneSchema,
  EngineEventSchema,
  HoldSchema,
  MergeRequestSchema,
  MergeResultSchema,
  ModelSchema,
  NextSchema,
  NoteSchema,
  ProjectSchema,
  ReapSchema,
  RejectSchema,
  ReleaseSchema,
  ReviewTakeSchema,
  RunSchema,
  RunnerSchema,
  ServerEventSchema,
  StartRunnersResultSchema,
  StartRunnersSchema,
  StopRunnersSchema,
  TakeSchema,
  TaskDetailSchema,
  TaskEventSchema,
  UpdateProjectSchema,
  UpdateTaskSchema,
  UsageSchema,
  UsageSummarySchema,
  UsageByEnum,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success);

const task = {
  id: "SPR-3-SHARED-ADD_CORE_SCHEMAS",
  project_id: 1,
  title: "Схемы",
  sprint: 3,
  area: "SHARED",
  priority: "P0",
  status: "draft",
  branch: "task/SPR-3-SHARED-ADD_CORE_SCHEMAS",
  scope: ["app/shared/src/"],
  depends_on: [],
  check: "true",
  cost: 0,
  tokens: 0,
  returns: 0,
  created: "2026-11-24 23:33",
  updated: "2026-11-25 00:27",
};
const taskEvent = { id: 1, task_id: task.id, time: "2026-11-25 00:27", who: "dev-3", text: "взял" };
const run = {
  id: 1,
  project_id: 1,
  task_id: task.id,
  agent: "dev-3",
  role: "worker",
  engine: "claude",
  started: "2026-11-25 00:27:01",
  status: "running",
  exit_code: null,
  seconds: 0,
};
const usageFields = {
  status: "ok",
  turns: 3,
  input: 10,
  output: 20,
  cache_read: 5,
  cache_write: 6,
  cost_usd: 0.12,
  model: "sonnet",
};
const usage = { run_id: 1, ...usageFields };

test("TaskEvent и TaskDetail", () => {
  ok(TaskEventSchema, taskEvent);
  bad(TaskEventSchema, { ...taskEvent, time: "2026-11-25" });
  bad(TaskEventSchema, { ...taskEvent, task_id: "bad" });
  ok(TaskDetailSchema, { ...task, body: "## Цель", events: [taskEvent] });
  bad(TaskDetailSchema, { ...task, events: [] });
  bad(TaskDetailSchema, { ...task, body: "", events: [{ id: "x" }] });
});

test("Project", () => {
  const project = {
    id: 1,
    name: "sheberhana",
    path: "/Users/admin/qjira",
    main_branch: "main",
    check: "",
    setup: "",
    conflict_zones: [],
    review: false,
    auto_merge: false,
    created: "2026-11-25 00:00",
  };
  ok(ProjectSchema, project);
  bad(ProjectSchema, { ...project, path: "relative/path" });
  const created = CreateProjectSchema.parse({ name: "p", path: "/p" });
  assert.equal(created.main_branch, "main");
  assert.deepEqual(created.conflict_zones, []);
  assert.equal(created.review, false);
  bad(CreateProjectSchema, { name: "p" });
  bad(CreateProjectSchema, { name: "p", path: "p" });
  ok(UpdateProjectSchema, {});
  ok(UpdateProjectSchema, { review: true });
  bad(UpdateProjectSchema, { path: "p" });
});

test("Agent и Model", () => {
  const agent = { id: 1, name: "dev-1", role: "worker", engine: "claude", allowed_commands: [] };
  ok(AgentSchema, agent);
  ok(AgentSchema, { ...agent, budget_usd: 1.5, budget_tokens: 1000, model: "sonnet", instruction: "x" });
  bad(AgentSchema, { ...agent, role: "boss" });
  bad(AgentSchema, { ...agent, budget_usd: 0 });
  bad(AgentSchema, { ...agent, budget_tokens: 1.5 });
  const model = {
    id: 1,
    provider: "anthropic",
    model_id: "claude-sonnet-5-5",
    connection: "cli",
    price_input: 3,
    price_output: 15,
    price_cache_read: 0.3,
    price_cache_write: 3.75,
  };
  ok(ModelSchema, model);
  bad(ModelSchema, { ...model, connection: "oauth" });
  bad(ModelSchema, { ...model, price_input: -1 });
});

test("Run, Usage, UsageSummary", () => {
  ok(RunSchema, run);
  ok(RunSchema, { ...run, status: "ok", exit_code: 0, finished: "2026-11-25 00:30:00", seconds: 120, model: "sonnet" });
  bad(RunSchema, { ...run, started: "2026-11-25 00:27" });
  bad(RunSchema, { ...run, seconds: -1 });
  bad(RunSchema, { ...run, exit_code: 1.5 });
  ok(UsageSchema, usage);
  bad(UsageSchema, { ...usage, turns: -1 });
  bad(UsageSchema, { ...usage, cost_usd: -0.1 });
  bad(UsageSchema, { ...usage, run_id: undefined });
  ok(UsageByEnum, "day");
  bad(UsageByEnum, "week");
  const total = { runs: 2, tokens: 100, output: 40, cost_usd: 1, seconds: 60 };
  ok(UsageSummarySchema, { total, failed: 1, rows: [{ key: "dev-1", ...total }] });
  bad(UsageSummarySchema, { total, failed: -1, rows: [] });
  bad(UsageSummarySchema, { total, failed: 0, rows: [total] });
});

test("EngineEvent", () => {
  ok(EngineEventSchema, { type: "step", text: "читаю" });
  ok(EngineEventSchema, { type: "step", tool: "Read", text: "файл" });
  ok(EngineEventSchema, { type: "text", text: "привет" });
  ok(EngineEventSchema, { type: "usage", ...usageFields });
  ok(EngineEventSchema, { type: "end", exit_code: null });
  ok(EngineEventSchema, { type: "end", exit_code: 1, error: "boom" });
  bad(EngineEventSchema, { type: "unknown", text: "x" });
  bad(EngineEventSchema, { type: "text" });
  bad(EngineEventSchema, { type: "usage", ...usageFields, turns: -1 });
  bad(EngineEventSchema, { type: "end", exit_code: 1.5 });
});

test("Runner и ServerEvent", () => {
  const runner = { project_id: 1, name: "dev-1", task_id: null, alive: true, idle: true };
  ok(RunnerSchema, runner);
  bad(RunnerSchema, { ...runner, alive: "yes" });
  ok(ServerEventSchema, { type: "task.changed", project_id: 1, task });
  ok(ServerEventSchema, { type: "task.event", project_id: 1, task_id: task.id, event: taskEvent });
  ok(ServerEventSchema, { type: "run.started", run });
  ok(ServerEventSchema, {
    type: "run.event",
    run_id: 1,
    project_id: 1,
    task_id: null,
    event: { type: "text", text: "x" },
  });
  ok(ServerEventSchema, { type: "run.finished", run, usage });
  ok(ServerEventSchema, { type: "run.finished", run, usage: null });
  ok(ServerEventSchema, { type: "runner.state", ...runner });
  ok(ServerEventSchema, { type: "orchestra.typing", project_id: 1, orchestra_id: 2, build: 1, writing: ["cto", "orchestrator"] });
  ok(ServerEventSchema, { type: "orchestra.typing", project_id: 1, orchestra_id: 2, build: 1, writing: [] });
  const notification = {
    id: 1,
    kind: "hold_question" as const,
    project_id: 1,
    task_id: task.id,
    title: "Вопрос агента",
    text: "Уточните формат",
    url: `/p/1/tasks/${task.id}`,
    time: "2026-11-25 00:27:01",
    read: false,
  };
  ok(ServerEventSchema, { type: "notification", project_id: 1, notification });
  bad(ServerEventSchema, { type: "notification", notification });
  bad(ServerEventSchema, { type: "notification", project_id: 1, notification: { ...notification, kind: "nope" } });
  bad(ServerEventSchema, { type: "orchestra.typing", project_id: 1, orchestra_id: 2, build: 0, writing: [] });
  bad(ServerEventSchema, { type: "orchestra.typing", project_id: 1, orchestra_id: 2, build: 1 });
  bad(ServerEventSchema, { type: "run.started.x", run });
  bad(ServerEventSchema, { type: "task.changed", project_id: 1 });
  bad(ServerEventSchema, { type: "runner.state", name: "dev-1" });
  bad(ServerEventSchema, { type: "run.event", run_id: 1, project_id: 1, task_id: null, event: { type: "nope" } });
});

test("CreateTask и UpdateTask", () => {
  const created = CreateTaskSchema.parse({ id: task.id, title: "t" });
  assert.equal(created.priority, "P2");
  ok(CreateTaskSchema, { id: task.id, title: "t", draft: true, scope: ["a/"], max_turns: 10, body: "x" });
  bad(CreateTaskSchema, { id: "bad", title: "t" });
  bad(CreateTaskSchema, { id: task.id });
  bad(CreateTaskSchema, { id: task.id, title: "t", priority: "P9" });
  ok(UpdateTaskSchema, {});
  ok(UpdateTaskSchema, { title: "x", max_turns: 5, body: "b" });
  bad(UpdateTaskSchema, { priority: "P9" });
  bad(UpdateTaskSchema, { scope: "a/" });
});

test("Тела запросов", () => {
  ok(NoteSchema, { who: "dev", text: "x" });
  bad(NoteSchema, { who: "dev", text: "" });
  ok(TakeSchema, { agent: "dev", force: true });
  bad(TakeSchema, {});
  ok(HoldSchema, { reason: "r" });
  bad(HoldSchema, { reason: "" });
  ok(ReleaseSchema, {});
  bad(ReleaseSchema, { reason: 1 });
  ok(ReviewTakeSchema, { agent: "rev", id: task.id, area: "CORE" });
  bad(ReviewTakeSchema, { agent: "rev", id: "bad" });
  ok(ApproveSchema, { agent: "rev" });
  bad(ApproveSchema, { text: "x" });
  ok(RejectSchema, { agent: "rev", text: "плохо" });
  bad(RejectSchema, { agent: "rev" });
  bad(RejectSchema, { agent: "rev", text: "" });
  ok(NextSchema, { agent: "dev", area: "CORE" });
  bad(NextSchema, {});
  ok(DoneSchema, {});
  bad(DoneSchema, { force: "yes" });
  ok(MergeRequestSchema, {});
  ok(MergeRequestSchema, { id: task.id });
  bad(MergeRequestSchema, { id: "bad" });
  ok(ReapSchema, { minutes: 0 });
  bad(ReapSchema, { minutes: -1 });
  bad(ReapSchema, { minutes: 1.5 });
  ok(StopRunnersSchema, {});
  ok(StopRunnersSchema, { name: "dev-1" });
  bad(StopRunnersSchema, { name: 1 });
});

test("StartRunners", () => {
  ok(StartRunnersSchema, { count: 1 });
  ok(StartRunnersSchema, { count: 20, area: "CORE", engine: "claude", budget_usd: 5, budget_tokens: 1000, auto_merge: true });
  bad(StartRunnersSchema, { count: 0 });
  bad(StartRunnersSchema, { count: 21 });
  bad(StartRunnersSchema, { count: 1.5 });
  bad(StartRunnersSchema, { count: 1, budget_usd: "abc" });
  bad(StartRunnersSchema, { count: 1, budget_usd: 0 });
  bad(StartRunnersSchema, { count: 1, budget_tokens: 1.5 });
  bad(StartRunnersSchema, { count: 1, budget_tokens: 0 });
});

test("AnswerTask: вариант с 1 до QUESTION_OPTIONS_MAX или текст", () => {
  ok(AnswerTaskSchema, { option: 1 });
  ok(AnswerTaskSchema, { option: QUESTION_OPTIONS_MAX, text: "и ещё" });
  ok(AnswerTaskSchema, { text: "свой ответ" });
  bad(AnswerTaskSchema, {});
  bad(AnswerTaskSchema, { text: "  " });
  bad(AnswerTaskSchema, { option: 0 });
  bad(AnswerTaskSchema, { option: QUESTION_OPTIONS_MAX + 1 });
  bad(AnswerTaskSchema, { option: 1.5 });
});

test("AttentionItem: поля вопроса и вид stalled; старый пункт без новых полей проходит", () => {
  const base = { project_id: 1, project_name: "p", task_id: task.id, title: "t", text: "x", time: "2026-11-28 10:00:00", who: "dev-1" };
  ok(AttentionItemSchema, { ...base, kind: "question" });
  ok(AttentionItemSchema, { ...base, kind: "question", question: "Что выбрать?", options: ["а", "б"], details: "пояснение", blocks: 7 });
  ok(AttentionItemSchema, { ...base, kind: "hold", question: null, details: "x", blocks: 0 });
  ok(AttentionItemSchema, { ...base, kind: "stalled", engine: "claude", model: null, changed_files: 3, blocks: 1 });
  ok(AttentionItemSchema, { ...base, kind: "stalled", engine: null, model: null, changed_files: null });
  bad(AttentionItemSchema, { ...base, kind: "question", blocks: -1 });
  bad(AttentionItemSchema, { ...base, kind: "question", options: "а" });
  assert.equal(AttentionKindSchema.options.at(-1), "stalled");
});

test("Ответы API", () => {
  ok(CheckResultSchema, { ok: true, skipped: false, output: "" });
  bad(CheckResultSchema, { ok: true, output: "" });
  ok(StartRunnersResultSchema, { started: ["dev-1"] });
  ok(StartRunnersResultSchema, { started: [], warning: "w" });
  bad(StartRunnersResultSchema, { started: "dev-1" });
  ok(MergeResultSchema, { id: task.id, result: "merged", sha: "abc", message: "ok" });
  bad(MergeResultSchema, { id: task.id, result: "conflict", message: "x" });
  bad(MergeResultSchema, { id: task.id, result: "skipped" });
});
