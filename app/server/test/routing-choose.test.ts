import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent, RoutingRules, Task } from "@sheberhana/shared";
import { chooseModel, choiceLine } from "../src/routing/choose.ts";
import type { ChoiceInput } from "../src/routing/choose.ts";
// только для сравнения с нынешним поведением
import { agentEngine, taskEngine } from "../src/runner/worker.ts";

const NONE: RoutingRules = { easy: null, normal: null, hard: null };

function input(over: Partial<ChoiceInput> = {}): ChoiceInput {
  return { task: {}, runnerEngine: "claude", base: "normal", level: "normal", project: NONE, global: NONE, ...over };
}

const OPUS = { engine: "claude", model: "claude-opus-5-5" };
const HAIKU = { engine: "claude", model: "claude-haiku-5-5" };

test("каждый из пяти источников", () => {
  const agent = chooseModel(input({ agent: { engine: "claude", model: "a-model" }, task: { model: "t-model" } }));
  assert.deepEqual(agent, { engine: "claude", model: "a-model", source: "agent", reason: "модель агента: a-model" });

  const task = chooseModel(input({ task: { model: "t-model" }, project: { ...NONE, normal: OPUS } }));
  assert.deepEqual(task, { engine: "claude", model: "t-model", source: "task", reason: "модель задачи: t-model" });

  const project = chooseModel(input({ base: "hard", level: "hard", project: { ...NONE, hard: OPUS }, global: { ...NONE, hard: HAIKU } }));
  assert.deepEqual(project, {
    engine: "claude",
    model: "claude-opus-5-5",
    source: "project_rule",
    level: "hard",
    reason: "правило проекта: сложная → claude-opus-5-5",
  });

  const global = chooseModel(input({ base: "easy", level: "easy", global: { ...NONE, easy: HAIKU } }));
  assert.deepEqual(global, {
    engine: "claude",
    model: "claude-haiku-5-5",
    source: "global_rule",
    level: "easy",
    reason: "общее правило: лёгкая → claude-haiku-5-5",
  });

  const def = chooseModel(input());
  assert.deepEqual(def, {
    engine: "claude",
    source: "engine_default",
    reason: "модель движка claude по умолчанию: нет правила для уровня «обычная»",
  });
});

test("агент главнее задачи: и движок, и модель", () => {
  const c = chooseModel(input({ agent: { engine: "fake", model: "a" }, task: { engine: "claude", model: "t" } }));
  assert.equal(c.engine, "fake");
  assert.equal(c.model, "a");
  assert.equal(c.source, "agent");
  // агент без модели — модель задачи для того же движка
  const t = chooseModel(input({ agent: { engine: "fake" }, task: { engine: "fake", model: "t" } }));
  assert.deepEqual([t.engine, t.model, t.source], ["fake", "t", "task"]);
});

test("модель задачи с чужим движком не берётся", () => {
  const c = chooseModel(input({ agent: { engine: "claude" }, task: { engine: "fake", model: "t" } }));
  assert.equal(c.engine, "claude");
  assert.equal(c.model, undefined);
  assert.equal(c.source, "engine_default");
  // без своего движка модель задачи — только для claude
  const f = chooseModel(input({ runnerEngine: "fake", task: { model: "t" } }));
  assert.deepEqual([f.engine, f.model, f.source], ["fake", undefined, "engine_default"]);
});

test("правило проекта главнее общего; пустое правило проекта → общее", () => {
  const p = chooseModel(input({ project: { ...NONE, normal: OPUS }, global: { ...NONE, normal: HAIKU } }));
  assert.deepEqual([p.model, p.source], ["claude-opus-5-5", "project_rule"]);
  const g = chooseModel(input({ project: { ...NONE, hard: OPUS }, global: { ...NONE, normal: HAIKU } }));
  assert.deepEqual([g.model, g.source], ["claude-haiku-5-5", "global_rule"]);
});

test("правило с другим движком пропускается, и это видно в причине", () => {
  const gem = { engine: "gemini", model: "g-pro" };
  const g = chooseModel(input({ project: { ...NONE, normal: gem }, global: { ...NONE, normal: HAIKU } }));
  assert.deepEqual([g.engine, g.model, g.source], ["claude", "claude-haiku-5-5", "global_rule"]);

  const d = chooseModel(input({ project: { ...NONE, normal: gem } }));
  assert.equal(d.source, "engine_default");
  assert.equal(d.engine, "claude");
  assert.equal(d.reason, "модель движка claude по умолчанию: правило проекта для gemini пропущено: движок запуска claude");

  const both = chooseModel(input({ project: { ...NONE, normal: gem }, global: { ...NONE, normal: gem } }));
  assert.equal(
    both.reason,
    "модель движка claude по умолчанию: правило проекта для gemini пропущено: движок запуска claude; " +
      "общее правило для gemini пропущено: движок запуска claude",
  );
});

test("повышенный уровень в причине", () => {
  const c = chooseModel(input({ base: "easy", level: "hard", project: { ...NONE, hard: OPUS } }));
  assert.equal(c.level, "hard");
  assert.equal(c.reason, "правило проекта: сложная → claude-opus-5-5 (повышено с «лёгкая»)");
  const d = chooseModel(input({ base: "normal", level: "hard" }));
  assert.equal(d.reason, "модель движка claude по умолчанию: нет правила для уровня «сложная» (повышено с «обычная»)");
});

test("choiceLine — строка в журнал", () => {
  assert.equal(
    choiceLine(chooseModel(input({ base: "hard", level: "hard", project: { ...NONE, hard: OPUS } }))),
    "модель: claude claude-opus-5-5 — правило проекта: сложная → claude-opus-5-5",
  );
  assert.equal(
    choiceLine(chooseModel(input({ runnerEngine: "fake" }))),
    "модель: fake по умолчанию — модель движка fake по умолчанию: нет правила для уровня «обычная»",
  );
});

test("совместимость: при пустых правилах — как taskEngine/agentEngine", () => {
  const baseTask = {
    id: "SPR-1-A-ONE",
    project_id: 1,
    title: "t",
    sprint: 1,
    area: "A",
    priority: "P2",
    status: "work",
    branch: "task/SPR-1-A-ONE",
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: "2000-01-01 00:00:00",
    updated: "2000-01-01 00:00:00",
  } as unknown as Task;
  const baseAgent: Agent = { id: 1, name: "a", role: "worker", engine: "claude", allowed_commands: [] };

  const engines = [undefined, "claude", "fake"];
  const models = [undefined, "t-model"];
  let cases = 0;
  for (const runner of ["claude", "fake"]) {
    for (const te of engines) {
      for (const tm of models) {
        const task: Task = { ...baseTask };
        if (te) task.engine = te;
        if (tm) task.model = tm;
        const choiceTask: ChoiceInput["task"] = {};
        if (te) choiceTask.engine = te;
        if (tm) choiceTask.model = tm;

        const want = taskEngine(task, runner);
        const got = chooseModel(input({ task: choiceTask, runnerEngine: runner }));
        assert.deepEqual([got.engine, got.model], [want.engine, want.model], `без агента: ${runner}/${te}/${tm}`);
        cases++;

        for (const ae of ["claude", "fake"]) {
          for (const am of [undefined, "a-model"]) {
            const agent: Agent = { ...baseAgent, engine: ae };
            if (am) agent.model = am;
            const choiceAgent: NonNullable<ChoiceInput["agent"]> = { engine: ae };
            if (am) choiceAgent.model = am;
            const wantA = agentEngine(task, agent);
            const gotA = chooseModel(input({ task: choiceTask, agent: choiceAgent, runnerEngine: runner }));
            assert.deepEqual([gotA.engine, gotA.model], [wantA.engine, wantA.model], `агент ${ae}/${am}: ${te}/${tm}`);
            cases++;
          }
        }
      }
    }
  }
  assert.equal(cases, 2 * 3 * 2 * 5);
});

const CATALOG = [
  { provider: "anthropic", engine: "claude", model_id: "claude-opus-5-5", tier: "strong", price_input: 15.1, price_output: 75.2 },
  { provider: "anthropic", engine: "claude", model_id: "claude-sonnet-5-5", tier: "mid", price_input: 3.1, price_output: 15.2 },
  { provider: "anthropic", engine: "claude", model_id: "claude-haiku-5-5", tier: "cheap", price_input: 1.1, price_output: 5.2 },
  { provider: "anthropic", engine: "claude", model_id: "claude-haiku-old", tier: "cheap", price_input: 2.3, price_output: 9.4 },
  { provider: "google", engine: "gemini", model_id: "gemini-flash", tier: "cheap", price_input: 0.1, price_output: 0.2 },
] satisfies NonNullable<ChoiceInput["catalog"]>;
const GEMINI_RULE = { engine: "gemini", model: "gemini-pro" };

test("смена движка: правило другого движка → модель движка запуска по уровню из каталога", () => {
  const n = chooseModel(input({ project: { ...NONE, normal: GEMINI_RULE }, catalog: CATALOG }));
  assert.equal(n.engine, "claude");
  assert.equal(n.model, "claude-sonnet-5-5");
  assert.equal(n.level, "normal");
  assert.equal(
    n.reason,
    "правило уровня «обычная» для claude: модель класса mid из каталога → claude-sonnet-5-5 (правило проекта для gemini пропущено: движок запуска claude)",
  );
  const h = chooseModel(input({ base: "hard", level: "hard", global: { ...NONE, hard: GEMINI_RULE }, catalog: CATALOG }));
  assert.equal(h.model, "claude-opus-5-5");
});

test("смена движка: easy → самая дешёвая модель движка", () => {
  const e = chooseModel(input({ base: "easy", level: "easy", project: { ...NONE, easy: GEMINI_RULE }, catalog: CATALOG }));
  assert.equal(e.model, "claude-haiku-5-5");
  assert.match(choiceLine(e), /^модель: claude claude-haiku-5-5 — правило уровня «лёгкая» для claude/);
});

test("смена движка: правило области другого движка тоже ведёт в каталог", () => {
  const a = chooseModel(input({ area: "web", projectByArea: { WEB: GEMINI_RULE }, catalog: CATALOG }));
  assert.equal(a.model, "claude-sonnet-5-5");
  assert.match(a.reason, /правило области WEB \(проект\) для gemini пропущено/);
});

test("смена движка: в каталоге нет подходящего → engine_default с причиной", () => {
  const rules = { ...NONE, normal: GEMINI_RULE };
  const d = chooseModel(input({ project: rules, catalog: CATALOG.filter((m) => m.tier !== "mid") }));
  assert.deepEqual(d, {
    engine: "claude",
    source: "engine_default",
    reason: "модель движка claude по умолчанию: правило проекта для gemini пропущено: движок запуска claude",
  });
  assert.equal(chooseModel(input({ project: rules, catalog: [] })).model, undefined);
});

test("без пропущенного правила каталог не используется", () => {
  assert.equal(chooseModel(input({ catalog: CATALOG })).model, undefined);
  assert.equal(chooseModel(input({ project: { ...NONE, normal: OPUS }, catalog: CATALOG })).model, "claude-opus-5-5");
});
