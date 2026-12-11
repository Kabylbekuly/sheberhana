import { test } from "node:test";
import assert from "node:assert/strict";
import type { RoutingRules } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { effectiveRouting, getProjectRouting, getRouting, setRouting, withAreaDefaults } from "../db/routing.ts";
import { chooseModel, choiceLine } from "./choose.ts";
import type { ChoiceInput } from "./choose.ts";

const SONNET = { engine: "claude", model: "claude-sonnet-5-5" };
const RULES: RoutingRules = { easy: null, normal: SONNET, hard: null };

function choose(db: ReturnType<typeof openDb>, area: string, engine: string) {
  const global = getRouting(db);
  const own = getProjectRouting(db, 1);
  const i: ChoiceInput = {
    task: {},
    runnerEngine: engine,
    base: "normal",
    level: "normal",
    project: own.rules,
    global: global.rules,
    area,
    projectByArea: own.by_area,
    globalByArea: withAreaDefaults(global.by_area),
  };
  return chooseModel(i);
}

test("без настроек TEXT и MARKETING → antigravity; строка журнала называет правило области", () => {
  const db = openDb(":memory:");
  for (const area of ["TEXT", "MARKETING"]) {
    const c = choose(db, area, "antigravity");
    assert.equal(c.engine, "antigravity");
    assert.equal(c.source, "global_rule");
    assert.match(choiceLine(c), /правило области /);
  }
  const eff = effectiveRouting(getRouting(db), getProjectRouting(db, 1));
  assert.equal(eff.by_area?.TEXT?.rule.engine, "antigravity");
  assert.equal(eff.by_area?.MARKETING?.rule.engine, "antigravity");
});

test("явное правило владельца побеждает умолчание", () => {
  const db = openDb(":memory:");
  setRouting(db, { ...getRouting(db), by_area: { TEXT: SONNET } });
  const c = choose(db, "TEXT", "claude");
  assert.equal(c.model, "claude-sonnet-5-5");
  assert.equal(c.reason, "правило области TEXT (общее): claude-sonnet-5-5");
  assert.equal(withAreaDefaults(getRouting(db).by_area).MARKETING?.engine, "antigravity");
});

test("движка antigravity нет → правило сложности (Claude), причина в reason", () => {
  const db = openDb(":memory:");
  setRouting(db, { ...getRouting(db), rules: RULES });
  const c = choose(db, "MARKETING", "claude");
  assert.deepEqual([c.engine, c.model], ["claude", "claude-sonnet-5-5"]);
  assert.match(c.reason, /правило области MARKETING \(общее\) для antigravity пропущено/);
});

test("область SERVER умолчаниями не затронута", () => {
  const db = openDb(":memory:");
  assert.equal(getRouting(db).by_area?.SERVER, undefined);
  setRouting(db, { ...getRouting(db), rules: RULES });
  const c = choose(db, "SERVER", "claude");
  assert.equal(c.reason, "общее правило: обычная → claude-sonnet-5-5");
});
