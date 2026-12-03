import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_PRESETS,
  AgentLevelSchema,
  AgentSchema,
  CreateAgentSchema,
  LEVEL_DESCRIPTIONS,
  LEVEL_LABELS,
  UpdateAgentSchema,
} from "../src/index.ts";

test("уровни: три значения, подписи и описания", () => {
  assert.deepEqual(AgentLevelSchema.options, ["junior", "middle", "senior"]);
  assert.deepEqual(LEVEL_LABELS, { junior: "джун", middle: "мидл", senior: "сеньор" });
  for (const l of AgentLevelSchema.options) assert.ok(LEVEL_DESCRIPTIONS[l].length > 0);
  assert.equal(AgentLevelSchema.safeParse("lead").success, false);
});

test("level в схемах агента: необязателен, в правке null убирает", () => {
  const base = { name: "a", role: "worker", engine: "claude" };
  assert.equal(CreateAgentSchema.parse(base).level, undefined);
  assert.equal(CreateAgentSchema.parse({ ...base, level: "senior" }).level, "senior");
  assert.equal(CreateAgentSchema.safeParse({ ...base, level: "boss" }).success, false);
  assert.equal(UpdateAgentSchema.parse({ level: null }).level, null);
  assert.equal(AgentSchema.parse({ id: 1, ...base, allowed_commands: [], level: "junior" }).level, "junior");
});

test("готовые агенты: каждый проходит CreateAgentSchema", () => {
  assert.ok(AGENT_PRESETS.length >= 9);
  for (const p of AGENT_PRESETS) {
    const { key: _k, title: _t, summary: _s, model_tier: _m, ...rest } = p;
    assert.doesNotThrow(() => CreateAgentSchema.parse(rest), p.key);
    assert.ok(p.title.length > 0 && p.summary.length > 0);
    assert.equal(p.engine, "claude");
  }
});

test("готовые агенты: key и имена уникальны, есть все уровни и роли", () => {
  assert.equal(new Set(AGENT_PRESETS.map((p) => p.key)).size, AGENT_PRESETS.length);
  assert.equal(new Set(AGENT_PRESETS.map((p) => p.name)).size, AGENT_PRESETS.length);
  assert.deepEqual(new Set(AGENT_PRESETS.map((p) => p.level)), new Set(["junior", "middle", "senior"]));
  assert.deepEqual(new Set(AGENT_PRESETS.map((p) => p.role)), new Set(["worker", "reviewer", "lead"]));
  assert.deepEqual(
    AGENT_PRESETS.map((p) => p.key),
    ["junior-dev", "dev", "senior-dev", "frontend-dev", "backend-dev", "test-fixer", "reviewer", "senior-reviewer", "lead"],
  );
});

test("готовые агенты: инструкция 5–10 строк до 4000 знаков, потолок и уровень модели по уровню", () => {
  const usd = { junior: 1, middle: 3, senior: 8 };
  const tier = { junior: "cheap", middle: "mid", senior: "strong" };
  for (const p of AGENT_PRESETS) {
    const n = p.instruction.split("\n").length;
    assert.ok(n >= 5 && n <= 10, `${p.key}: ${n} строк`);
    assert.ok(p.instruction.length <= 4000);
    assert.equal(p.budget_usd, usd[p.level], p.key);
    assert.equal(p.model_tier, tier[p.level], p.key);
  }
});
