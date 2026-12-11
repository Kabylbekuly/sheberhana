import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent, Complexity, ModelTier } from "@sheberhana/shared";
import { pickAgent } from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";

// Дорогая модель (strong) берётся только для сложных задач, пока есть кандидаты ниже.

function cand(id: number, model: string, tier: ModelTier | undefined, engine = "claude"): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role: "worker", engine, model, allowed_commands: [] };
  const c: PickCandidate = { agent, installed: true, role_key: "backend", role_title: "Бэкенд" };
  if (tier) c.tier = tier;
  return c;
}

function input(level: Complexity, agents: PickCandidate[], over: Partial<PickInput> = {}): PickInput {
  return {
    kind: "worker",
    task: { area: "SERVER", complexity: level },
    project: { agent_pick: "rotate" },
    agents,
    ruled: { engine: "claude", model: "sonnet", level, base: level },
    history: [],
    ...over,
  };
}

const haiku = cand(1, "haiku", "cheap");
const sonnet = cand(2, "sonnet", "mid");
const fable = cand(3, "fable", "strong");

test("normal не берёт strong при наличии mid, даже если у strong меньший id", () => {
  const strongFirst = cand(0, "fable", "strong");
  const r = pickAgent(input("normal", [strongFirst, sonnet]));
  assert.equal(r.agent?.agent.model, "sonnet");
});

test("easy не берёт strong при наличии cheap или mid", () => {
  const r = pickAgent(input("easy", [fable, sonnet, haiku]));
  assert.notEqual(r.agent?.agent.model, "fable");
});

test("модель без известного уровня не считается strong", () => {
  const r = pickAgent(input("normal", [fable, cand(5, "mystery", undefined)]));
  assert.equal(r.agent?.agent.model, "mystery");
});

test("hard берёт strong", () => {
  const r = pickAgent(input("hard", [sonnet, fable]));
  assert.equal(r.agent?.agent.model, "fable");
});

test("в пуле только strong — берётся с пометкой, задача не встаёт", () => {
  const r = pickAgent(input("normal", [fable]));
  assert.equal(r.agent?.agent.model, "fable");
});

test("повышенная до hard задача берёт strong", () => {
  const r = pickAgent(input("normal", [sonnet, fable], { ruled: { engine: "claude", model: "fable", level: "hard", base: "normal" } }));
  assert.equal(r.agent?.agent.model, "fable");
});

test("явная модель задачи не режется", () => {
  const r = pickAgent(input("normal", [sonnet, fable], { task: { area: "SERVER", complexity: "normal", model: "fable" } }));
  assert.equal(r.agent?.agent.model, "fable");
});

test("движок задачи без модели: normal берёт mid, а не strong", () => {
  const r = pickAgent(input("normal", [fable, sonnet], { task: { area: "SERVER", complexity: "normal", engine: "claude" } }));
  assert.equal(r.agent?.agent.model, "sonnet");
});

test("движок задачи без модели: hard берёт strong", () => {
  const r = pickAgent(input("hard", [fable, sonnet], { task: { area: "SERVER", complexity: "hard", engine: "claude" } }));
  assert.equal(r.agent?.agent.model, "fable");
});

test("режим role берёт модель по правилам сложности", () => {
  const r = pickAgent(input("normal", [fable, sonnet], { project: { agent_pick: "role" } }));
  assert.equal(r.agent?.agent.model, "sonnet");
});
