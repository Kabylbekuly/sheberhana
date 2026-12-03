import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentCommandSchema,
  AgentNameSchema,
  AgentSchema,
  CreateAgentSchema,
  CreateModelSchema,
  EngineInfoSchema,
  EnginePingResultSchema,
  EnginePingSchema,
  ROLE_RIGHTS,
  RunSchema,
  RunnerSchema,
  ServerEventSchema,
  StartAgentSchema,
  UpdateAgentSchema,
  UpdateModelSchema,
  engineProvider,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success);

test("AgentNameSchema: латиница, цифры, _.-; не с пробелом и не кириллицей", () => {
  ok(AgentNameSchema, "dev-1");
  ok(AgentNameSchema, "Rev_2.a");
  ok(AgentNameSchema, "a".repeat(40));
  bad(AgentNameSchema, "a".repeat(41));
  bad(AgentNameSchema, "dev 1");
  bad(AgentNameSchema, "агент");
  bad(AgentNameSchema, "-dev");
  bad(AgentNameSchema, "");
});

test("AgentCommandSchema: без символов оболочки", () => {
  assert.equal(AgentCommandSchema.parse("  npm test  "), "npm test");
  ok(AgentCommandSchema, "make lint");
  bad(AgentCommandSchema, "   ");
  bad(AgentCommandSchema, "npm test && rm -rf /");
  bad(AgentCommandSchema, "ls; rm x");
  bad(AgentCommandSchema, "echo $(id)");
  for (const ch of ["|", "`", "$", "<", ">", "(", ")", "&", "\n"]) bad(AgentCommandSchema, `npm ${ch} x`);
});

test("CreateAgentSchema: поля, умолчания и потолки", () => {
  const a = CreateAgentSchema.parse({ name: "dev-1", role: "worker", engine: "claude" });
  assert.deepEqual(a.allowed_commands, []);
  ok(CreateAgentSchema, {
    name: "rev",
    role: "reviewer",
    engine: "claude",
    model: "claude-sonnet-5-5",
    instruction: "x".repeat(4000),
    allowed_commands: ["npm test"],
    budget_usd: 1.5,
    budget_tokens: 1000,
  });
  bad(CreateAgentSchema, { name: "dev 1", role: "worker", engine: "claude" });
  bad(CreateAgentSchema, { name: "dev", role: "boss", engine: "claude" });
  bad(CreateAgentSchema, { name: "dev", role: "worker", engine: "" });
  bad(CreateAgentSchema, { name: "dev", role: "worker", engine: "claude", instruction: "x".repeat(4001) });
  bad(CreateAgentSchema, { name: "dev", role: "worker", engine: "claude", allowed_commands: ["a && b"] });
  bad(CreateAgentSchema, { name: "dev", role: "worker", engine: "claude", allowed_commands: Array(51).fill("ls") });
  bad(CreateAgentSchema, { name: "dev", role: "worker", engine: "claude", budget_usd: 0 });
  bad(CreateAgentSchema, { name: "dev", role: "worker", engine: "claude", budget_tokens: 1.5 });
});

test("UpdateAgentSchema: null снимает, name и лишние поля — ошибка", () => {
  ok(UpdateAgentSchema, {});
  ok(UpdateAgentSchema, { role: "reviewer", engine: "gemini", allowed_commands: ["npm test"] });
  ok(UpdateAgentSchema, { model: null, instruction: null, budget_usd: null, budget_tokens: null });
  bad(UpdateAgentSchema, { name: "other" });
  bad(UpdateAgentSchema, { extra: 1 });
  bad(UpdateAgentSchema, { engine: null });
  bad(UpdateAgentSchema, { allowed_commands: ["ls; rm"] });
  bad(UpdateAgentSchema, { budget_usd: -1 });
});

test("role_id: с ролью role и имя (при модели) можно не задавать", () => {
  ok(CreateAgentSchema, { role_id: 1, engine: "claude", model: "claude-opus-5-5" });
  ok(CreateAgentSchema, { name: "a", role_id: 1, engine: "claude" });
  ok(CreateAgentSchema, { name: "a", role: "lead", role_id: 1, engine: "claude" });
  bad(CreateAgentSchema, { role_id: 1, engine: "claude" });
  bad(CreateAgentSchema, { name: "a", engine: "claude" });
  bad(CreateAgentSchema, { role: "worker", engine: "claude", model: "m" });
  bad(CreateAgentSchema, { name: "a", role_id: 0, engine: "claude" });
  bad(CreateAgentSchema, { name: "a", role_id: 1.5, engine: "claude" });
  ok(UpdateAgentSchema, { role_id: 3 });
  ok(UpdateAgentSchema, { role_id: null });
  bad(UpdateAgentSchema, { role_id: "x" });
  ok(AgentSchema, { id: 1, name: "a", role: "worker", engine: "claude", allowed_commands: [], role_id: 2 });
  ok(AgentSchema, { id: 1, name: "a", role: "worker", engine: "claude", allowed_commands: [] });
});

test("CreateModelSchema: trim, непустые, цены по умолчанию 0", () => {
  const m = CreateModelSchema.parse({ provider: " anthropic ", model_id: "claude-sonnet-5-5", connection: "cli" });
  assert.equal(m.provider, "anthropic");
  assert.equal(m.price_input, 0);
  assert.equal(m.price_output, 0);
  assert.equal(m.price_cache_read, 0);
  assert.equal(m.price_cache_write, 0);
  bad(CreateModelSchema, { provider: " ", model_id: "x", connection: "cli" });
  bad(CreateModelSchema, { provider: "a", model_id: "", connection: "cli" });
  bad(CreateModelSchema, { provider: "a", model_id: "x", connection: "web" });
  bad(CreateModelSchema, { provider: "a", model_id: "x", connection: "cli", price_input: -1 });
});

test("UpdateModelSchema: только подключение и цены, не пустой", () => {
  ok(UpdateModelSchema, { connection: "api_key" });
  ok(UpdateModelSchema, { price_output: 15 });
  bad(UpdateModelSchema, {});
  bad(UpdateModelSchema, { model_id: "x" });
  bad(UpdateModelSchema, { provider: "x" });
  bad(UpdateModelSchema, { price_input: -1 });
});

test("engineProvider", () => {
  assert.equal(engineProvider("claude"), "anthropic");
  assert.equal(engineProvider("gemini"), "google");
  assert.equal(engineProvider("codex"), "openai");
  assert.equal(engineProvider("fake"), "fake");
  assert.equal(engineProvider("toString"), "toString");
});

test("схемы движков", () => {
  ok(EngineInfoSchema, { name: "claude", installed: true, version: "2.1.0" });
  ok(EngineInfoSchema, { name: "codex", installed: false, message: "не найден" });
  bad(EngineInfoSchema, { name: "claude" });
  ok(EnginePingSchema, {});
  ok(EnginePingSchema, { model: "claude-sonnet-5-5" });
  ok(EnginePingResultSchema, { name: "claude", ok: false, message: "нет ключа", seconds: 0 });
  ok(EnginePingResultSchema, {
    name: "claude",
    ok: true,
    message: "ok",
    seconds: 3,
    model: "claude-sonnet-5-5",
    usage: { status: "ok", turns: 1, input: 10, output: 2, cache_read: 0, cache_write: 0, cost_usd: 0.001, model: "m" },
  });
  bad(EnginePingResultSchema, { name: "claude", ok: true, message: "ok", seconds: 1.5 });
  bad(EnginePingResultSchema, { name: "claude", ok: true, message: "ok", seconds: -1 });
});

test("ROLE_RIGHTS для трёх ролей", () => {
  assert.deepEqual(Object.keys(ROLE_RIGHTS).sort(), ["lead", "reviewer", "worker"]);
  const w = ROLE_RIGHTS.worker;
  assert.equal(w.label, "исполнитель");
  assert.deepEqual([w.edit, w.commands, w.decide, w.create_tasks, w.launch], [true, true, false, false, true]);
  assert.match(w.text, /берёт задачи/);
  const r = ROLE_RIGHTS.reviewer;
  assert.equal(r.label, "проверяющий");
  assert.deepEqual([r.edit, r.commands, r.decide, r.create_tasks, r.launch], [false, false, true, false, true]);
  assert.match(r.text, /одобрить или вернуть/);
  const l = ROLE_RIGHTS.lead;
  assert.equal(l.label, "lead");
  assert.deepEqual([l.edit, l.commands, l.decide, l.create_tasks, l.launch], [false, false, false, true, false]);
  assert.match(l.text, /этапе 5/);
});

const run = {
  id: 1,
  project_id: 1,
  task_id: null,
  agent: "dev-1",
  role: "worker",
  engine: "claude",
  started: "2026-11-25 12:00:00",
  status: "running",
  exit_code: null,
  seconds: 0,
};

test("RunSchema с agent_id и без", () => {
  ok(RunSchema, run);
  ok(RunSchema, { ...run, agent_id: 7 });
  bad(RunSchema, { ...run, agent_id: 1.5 });
});

test("RunnerSchema с role и agent_id и без", () => {
  const r = { project_id: 1, name: "dev-1", task_id: null, alive: true, idle: false };
  ok(RunnerSchema, r);
  ok(RunnerSchema, { ...r, agent_id: 3, role: "reviewer" });
  bad(RunnerSchema, { ...r, role: "boss" });
  ok(ServerEventSchema, { type: "runner.state", ...r, agent_id: 3, role: "worker" });
});

test("StartAgentSchema", () => {
  ok(StartAgentSchema, { agent_id: 1 });
  ok(StartAgentSchema, { agent_id: 1, area: "WEB", auto_merge: true });
  bad(StartAgentSchema, {});
  bad(StartAgentSchema, { agent_id: "1" });
});
