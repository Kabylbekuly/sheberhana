import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateOrchestraSchema,
  ORCHESTRA_DEFAULT_MAX_COST,
  ORCHESTRA_DEFAULT_MAX_ROUNDS,
  ORCHESTRA_GOAL_MAX,
  ORCHESTRA_MAX_ROUNDS_MAX,
  ORCHESTRA_MAX_ROUNDS_MIN,
  OrchestraBuildSchema,
  OrchestraBuildStatusSchema,
  OrchestraDetailSchema,
  OrchestraResultSchema,
  OrchestraResultStateSchema,
  OrchestraStageSchema,
  ORCHESTRA_SWARM_PARALLEL,
  RebuildOrchestraSchema,
  UpdateOrchestraSchema,
  OrchestraListItemSchema,
  OrchestraNextSchema,
  OrchestraTeamSchema,
  UpdateOrchestraRoleSchema,
  ServerEventSchema,
  OrchestraMessageAuthorSchema,
  OrchestraMessageKindSchema,
  OrchestraMessageSchema,
  OrchestraPhaseSchema,
  OrchestraReplySchema,
  ORCHESTRA_REPLY_TEXT_MAX,
  OrchestraRoleSchema,
  OrchestraSchema,
  OrchestraStatusSchema,
  OwnerMessageSchema,
} from "../src/index.ts";
import type {
  Orchestra,
  OrchestraBuild,
  OrchestraMessage,
  OrchestraRole,
} from "../src/index.ts";

const S0 = "2026-11-27 03:30:00";
const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, true, JSON.stringify(v));
const bad = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, false, JSON.stringify(v));

const orchestra: Orchestra = {
  kind: "build",
  source_id: null,
  id: 1,
  project_id: 2,
  goal: "Собрать оркестр",
  status: "running",
  autopilot: false,
  autopilot_swarm: false,
  max_rounds: 12,
  max_cost: 5,
  plan_id: null,
  main_task_id: null,
  report: "",
  created: S0,
  updated: S0,
};

const build: OrchestraBuild = {
  id: 10,
  orchestra_id: 1,
  number: 1,
  status: "running",
  summary: "",
  spec: "",
  contract: "",
  plan_id: null,
  created: S0,
  updated: S0,
};

const role: OrchestraRole = {
  id: 20,
  build_id: 10,
  key: "backend",
  title: "Бэкенд-разработчик",
  rights: "worker",
  instruction: "Делай API и базу",
  agent_id: 3,
  phase: "build",
  knowledge: ["docs/PLAN.md", "app/server/src/db"],
  from_role: "backend",
};

const message: OrchestraMessage = {
  id: 30,
  build_id: 10,
  author: "backend",
  to: ["cto", "qa-lead"],
  kind: "question",
  text: "Какая схема нужна?",
  reply_to: null,
  blocking: true,
  round: 1,
  run_id: 7,
  task_id: null,
  created: S0,
};

test("константы и перечисления оркестра", () => {
  assert.equal(ORCHESTRA_GOAL_MAX, 2000);
  assert.equal(ORCHESTRA_MAX_ROUNDS_MIN, 1);
  assert.equal(ORCHESTRA_MAX_ROUNDS_MAX, 50);
  assert.equal(ORCHESTRA_DEFAULT_MAX_ROUNDS, 12);
  assert.equal(ORCHESTRA_DEFAULT_MAX_COST, 5);

  assert.deepEqual(OrchestraStatusSchema.options, [
    "running",
    "paused",
    "summary",
    "approved",
    "swarm",
    "done",
    "stopped",
    "failed",
  ]);
  assert.deepEqual(OrchestraBuildStatusSchema.options, [
    "running",
    "paused",
    "summary",
    "approved",
    "rebuilt",
    "stopped",
  ]);
  assert.deepEqual(OrchestraPhaseSchema.options, ["need", "build", "curate", "review"]);
  assert.deepEqual(OrchestraMessageKindSchema.options, ["message", "question", "decision", "task", "system"]);

  bad(OrchestraStatusSchema, "rebuilt");
  bad(OrchestraBuildStatusSchema, "swarm");
  bad(OrchestraPhaseSchema, "plan");
  bad(OrchestraMessageKindSchema, "note");
});

test("OrchestraSchema: валидация, умолчания max_rounds/max_cost, границы", () => {
  assert.deepEqual(OrchestraSchema.parse(orchestra), orchestra);
  ok(OrchestraSchema, {
    ...orchestra,
    status: "swarm",
    autopilot: true,
    autopilot_swarm: true,
    plan_id: 4,
    main_task_id: "SPR-27-SERVER-MAIN",
  });

  const { max_rounds: _mr, max_cost: _mc, ...withoutDefaults } = orchestra;
  const parsed = OrchestraSchema.parse(withoutDefaults);
  assert.equal(parsed.max_rounds, 12);
  assert.equal(parsed.max_cost, 5);

  bad(OrchestraSchema, { ...orchestra, goal: "" });
  bad(OrchestraSchema, { ...orchestra, status: "unknown" });
  bad(OrchestraSchema, { ...orchestra, max_rounds: 0 });
  bad(OrchestraSchema, { ...orchestra, max_rounds: 51 });
  bad(OrchestraSchema, { ...orchestra, max_rounds: 2.5 });
  bad(OrchestraSchema, { ...orchestra, max_cost: 0 });
  bad(OrchestraSchema, { ...orchestra, max_cost: -1 });
  bad(OrchestraSchema, { ...orchestra, main_task_id: "" });
  bad(OrchestraSchema, { ...orchestra, created: "2026-11-27 03:30" });
});

test("OrchestraBuildSchema", () => {
  assert.deepEqual(OrchestraBuildSchema.parse(build), build);
  ok(OrchestraBuildSchema, { ...build, number: 2, status: "rebuilt", summary: "Итог сборки 1" });
  bad(OrchestraBuildSchema, { ...build, number: 0 });
  bad(OrchestraBuildSchema, { ...build, number: 1.5 });
  bad(OrchestraBuildSchema, { ...build, status: "failed" });
  bad(OrchestraBuildSchema, { ...build, updated: "bad" });
});

test("OrchestraRoleSchema", () => {
  assert.deepEqual(OrchestraRoleSchema.parse(role), role);
  ok(OrchestraRoleSchema, { ...role, agent_id: null, from_role: null, knowledge: [], instruction: "" });
  for (const rights of ["lead", "worker", "reviewer"]) ok(OrchestraRoleSchema, { ...role, rights });
  for (const phase of ["need", "build", "curate", "review"]) ok(OrchestraRoleSchema, { ...role, phase });
  bad(OrchestraRoleSchema, { ...role, key: "BadKey" });
  bad(OrchestraRoleSchema, { ...role, key: "1dev" });
  bad(OrchestraRoleSchema, { ...role, title: "" });
  bad(OrchestraRoleSchema, { ...role, rights: "admin" });
  bad(OrchestraRoleSchema, { ...role, phase: "ship" });
  bad(OrchestraRoleSchema, { ...role, from_role: "BAD" });
  bad(OrchestraRoleSchema, { ...role, knowledge: [123] });
});

test("OrchestraMessageSchema и OrchestraMessageAuthorSchema", () => {
  assert.deepEqual(OrchestraMessageSchema.parse(message), message);
  ok(OrchestraMessageAuthorSchema, "orchestrator");
  ok(OrchestraMessageAuthorSchema, "owner");
  ok(OrchestraMessageAuthorSchema, "qa-lead");
  bad(OrchestraMessageAuthorSchema, "");
  bad(OrchestraMessageAuthorSchema, "Owner");
  bad(OrchestraMessageAuthorSchema, "123");

  ok(OrchestraMessageSchema, {
    ...message,
    author: "orchestrator",
    to: [],
    kind: "system",
    reply_to: 1,
    blocking: false,
    round: 0,
    run_id: null,
  });
  ok(OrchestraMessageSchema, { ...message, author: "owner", kind: "decision", text: "" });
  bad(OrchestraMessageSchema, { ...message, author: "Bad Author" });
  bad(OrchestraMessageSchema, { ...message, to: ["BAD"] });
  bad(OrchestraMessageSchema, { ...message, kind: "chat" });
  bad(OrchestraMessageSchema, { ...message, round: -1 });
  bad(OrchestraMessageSchema, { ...message, round: 1.2 });
  bad(OrchestraMessageSchema, { ...message, blocking: 1 });
});

test("CreateOrchestraSchema: цель 1–2000, умолчания и границы", () => {
  assert.deepEqual(CreateOrchestraSchema.parse({ goal: "  Запустить фичу  " }), {
    kind: "build",
    goal: "Запустить фичу",
    autopilot: false,
    autopilot_swarm: false,
    max_rounds: 12,
    max_cost: 5,
  });
  assert.deepEqual(
    CreateOrchestraSchema.parse({
      goal: "a".repeat(2000),
      autopilot: true,
      autopilot_swarm: true,
      max_rounds: 50,
      max_cost: 0.25,
    }),
    {
      goal: "a".repeat(2000),
      kind: "build",
      autopilot: true,
      autopilot_swarm: true,
      max_rounds: 50,
      max_cost: 0.25,
    },
  );
  ok(CreateOrchestraSchema, { goal: "x", max_rounds: 1, max_cost: 0.01 });

  bad(CreateOrchestraSchema, {});
  bad(CreateOrchestraSchema, { goal: "   " });
  bad(CreateOrchestraSchema, { goal: "a".repeat(2001) });
  bad(CreateOrchestraSchema, { goal: "x", max_rounds: 0 });
  bad(CreateOrchestraSchema, { goal: "x", max_rounds: 51 });
  bad(CreateOrchestraSchema, { goal: "x", max_rounds: 10.5 });
  bad(CreateOrchestraSchema, { goal: "x", max_cost: 0 });
  bad(CreateOrchestraSchema, { goal: "x", max_cost: -2 });
});

test("OwnerMessageSchema: текст обрезается, to по умолчанию пустой список", () => {
  assert.deepEqual(OwnerMessageSchema.parse({ text: "  Уточнение  " }), {
    text: "Уточнение",
    to: [],
  });
  assert.deepEqual(OwnerMessageSchema.parse({ text: "Проверь", to: ["cto", "qa-lead"] }), {
    text: "Проверь",
    to: ["cto", "qa-lead"],
  });
  bad(OwnerMessageSchema, {});
  bad(OwnerMessageSchema, { text: "   " });
  bad(OwnerMessageSchema, { text: "ok", to: ["NotValid"] });
});

test("OrchestraListItemSchema: строка списка", () => {
  const item = { id: 1, goal: "Цель", status: "running", build: 1, messages: 3, created: S0, updated: S0 };
  ok(OrchestraListItemSchema, item);
  bad(OrchestraListItemSchema, { ...item, build: 0 });
  bad(OrchestraListItemSchema, { ...item, status: "weird" });
});

test("ServerEventSchema: orchestra.changed и orchestra.message", () => {
  ok(ServerEventSchema, { type: "orchestra.changed", project_id: 2, orchestra });
  ok(ServerEventSchema, { type: "orchestra.message", project_id: 2, orchestra_id: 1, build: 1, message });
  bad(ServerEventSchema, { type: "orchestra.message", project_id: 2, orchestra_id: 1, message });
  bad(ServerEventSchema, { type: "orchestra.changed", project_id: 2 });
});

test("OrchestraReplySchema: только text обязателен, остальное по умолчанию пусто, blocking = false", () => {
  const r = OrchestraReplySchema.parse({ text: "  Готово  " });
  assert.deepEqual(r, { text: "Готово", to: [], decisions: [], tasks: [], questions: [] });
  const full = OrchestraReplySchema.parse({
    text: "ок",
    to: ["cto"],
    decisions: ["Берём SQLite"],
    tasks: [{ to: "dev", text: "Сделай" }],
    questions: [{ to: "owner", text: "Срок?" }, { to: "cto", text: "Как?", blocking: true }],
  });
  assert.equal(full.questions[0]?.blocking, false);
  assert.equal(full.questions[1]?.blocking, true);
  bad(OrchestraReplySchema, {});
  bad(OrchestraReplySchema, { text: "   " });
  ok(OrchestraReplySchema, { text: "x".repeat(ORCHESTRA_REPLY_TEXT_MAX) });
  bad(OrchestraReplySchema, { text: "x".repeat(ORCHESTRA_REPLY_TEXT_MAX + 1) });
  bad(OrchestraReplySchema, { text: "ок", tasks: [{ to: "dev" }] });
});

const teamRole = (key: string, phase: string, over: Record<string, unknown> = {}) => ({
  key,
  title: key,
  rights: "worker",
  phase,
  instruction: "Делай",
  model: { engine: "claude", id: "sonnet" },
  why: "нужен",
  ...over,
});

function teamError(input: unknown): string {
  const r = OrchestraTeamSchema.safeParse(input);
  assert.equal(r.success, false);
  return r.error!.issues.map((i) => i.message).join("; ");
}

test("OrchestraTeamSchema: хорошая команда, значения по умолчанию", () => {
  const t = OrchestraTeamSchema.parse({ roles: [teamRole("editor", "need"), teamRole("backend", "build")] });
  assert.equal(t.roles.length, 2);
  assert.equal(t.roles[0]!.from_role, null);
  assert.deepEqual(t.roles[0]!.knowledge, []);
});

test("OrchestraTeamSchema: понятные ошибки — нет need, нет build, дубль ключа, пустые поля", () => {
  assert.match(teamError({ roles: [teamRole("a", "build")] }), /need/);
  assert.match(teamError({ roles: [teamRole("a", "need")] }), /build/);
  assert.match(teamError({ roles: [teamRole("a", "need"), teamRole("a", "build")] }), /«a» повторяется/);
  assert.match(teamError({ roles: [teamRole("a", "need", { why: "" }), teamRole("b", "build")] }), /зачем роль/);
  assert.match(teamError({ roles: [teamRole("a", "need", { instruction: " " }), teamRole("b", "build")] }), /инструкция/);
  assert.match(teamError({ roles: [] }), /need/);
  assert.match(teamError({}), /./);
});

test("новые поля итога: report, spec, contract, plan_id, task_id", () => {
  bad(OrchestraSchema, { ...orchestra, report: undefined });
  ok(OrchestraSchema, { ...orchestra, report: "# Отчёт" });
  ok(OrchestraBuildSchema, { ...build, spec: "# ТЗ", contract: "# Контракт", plan_id: 5 });
  bad(OrchestraBuildSchema, { ...build, spec: undefined });
  bad(OrchestraBuildSchema, { ...build, plan_id: 1.5 });
  ok(OrchestraMessageSchema, { ...message, task_id: "SPR-29-SERVER-X" });
  bad(OrchestraMessageSchema, { ...message, task_id: "" });
  bad(OrchestraMessageSchema, { ...message, task_id: undefined });
});

test("этап, состояние итога и константа роя", () => {
  assert.equal(ORCHESTRA_SWARM_PARALLEL, 2);
  for (const s of ["team", "need", "build", "summary", "swarm", "report"]) ok(OrchestraStageSchema, s);
  bad(OrchestraStageSchema, "done");
  for (const s of ["none", "running", "ready", "failed"]) ok(OrchestraResultStateSchema, s);
  bad(OrchestraResultStateSchema, "pending");
  ok(OrchestraResultSchema, { state: "ready", plan_id: 3, error: "" });
  bad(OrchestraResultSchema, { state: "ready", plan_id: 3 });
});

test("OrchestraDetailSchema: без новых полей — значения по умолчанию", () => {
  const detail = OrchestraDetailSchema.parse({
    orchestra,
    build,
    builds: [{ number: 1, status: "running" }],
    roles: [role],
    messages: [message],
  });
  assert.equal(detail.stage, "team");
  assert.deepEqual(detail.writing, []);
  assert.deepEqual(detail.spent, {});
  assert.equal(detail.spent_total, 0);
  assert.deepEqual(detail.result, { state: "none", plan_id: null, error: "" });

  const full = OrchestraDetailSchema.parse({
    ...detail,
    stage: "swarm",
    writing: ["cto"],
    spent: { cto: 0.5 },
    spent_total: 1.25,
    result: { state: "failed", plan_id: null, error: "нет ТЗ" },
  });
  assert.equal(full.stage, "swarm");
  assert.equal(full.spent.cto, 0.5);
  assert.equal(full.result.state, "failed");
  bad(OrchestraDetailSchema, { ...detail, stage: "nope" });
});

test("UpdateOrchestraSchema: пустое тело и лишние поля отклоняются, границы", () => {
  bad(UpdateOrchestraSchema, {});
  bad(UpdateOrchestraSchema, { goal: "x" });
  bad(UpdateOrchestraSchema, { autopilot: true, status: "done" });
  ok(UpdateOrchestraSchema, { autopilot: true });
  ok(UpdateOrchestraSchema, { autopilot_swarm: false, max_rounds: 50, max_cost: 0.5 });
  bad(UpdateOrchestraSchema, { max_rounds: 0 });
  bad(UpdateOrchestraSchema, { max_rounds: 51 });
  bad(UpdateOrchestraSchema, { max_cost: 0 });
});

test("RebuildOrchestraSchema: mode continue/fresh, text по умолчанию пуст", () => {
  assert.deepEqual(RebuildOrchestraSchema.parse({ mode: "continue" }), { mode: "continue", text: "" });
  assert.equal(RebuildOrchestraSchema.parse({ mode: "fresh", text: "  правки  " }).text, "правки");
  bad(RebuildOrchestraSchema, { mode: "other" });
  bad(RebuildOrchestraSchema, {});
  bad(RebuildOrchestraSchema, { mode: "fresh", text: "x".repeat(20_001) });
});

test("UpdateOrchestraRoleSchema: нужно хотя бы одно поле, лишних нет", () => {
  assert.equal(UpdateOrchestraRoleSchema.safeParse({}).success, false);
  assert.equal(UpdateOrchestraRoleSchema.safeParse({ title: "x" }).success, false);
  assert.equal(UpdateOrchestraRoleSchema.safeParse({ phase: "curate" }).success, true);
});

test("OrchestraNextSchema: либо слово 1–3 ролям, либо итог части", () => {
  ok(OrchestraNextSchema, { speakers: [{ role: "editor", about: "что нужно" }] });
  ok(OrchestraNextSchema, { speakers: [{ role: "a" }] });
  ok(OrchestraNextSchema, { phase_done: { summary: "Итог части" } });
  ok(OrchestraNextSchema, { speakers: [], phase_done: { summary: "x" } });
  bad(OrchestraNextSchema, {});
  bad(OrchestraNextSchema, { speakers: [] });
  bad(OrchestraNextSchema, { speakers: [{ role: "a" }], phase_done: { summary: "x" } });
  bad(OrchestraNextSchema, { phase_done: { summary: " " } });
  const four = ["a", "b", "c", "d"].map((role) => ({ role }));
  bad(OrchestraNextSchema, { speakers: four });
  ok(OrchestraNextSchema, { speakers: four.slice(0, 3) });
});

test("OwnerMessageSchema: reply_to необязателен", () => {
  assert.equal(OwnerMessageSchema.parse({ text: "да" }).reply_to, undefined);
  assert.equal(OwnerMessageSchema.parse({ text: "да", reply_to: 5 }).reply_to, 5);
});
