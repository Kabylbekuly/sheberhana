import assert from "node:assert/strict";
import test from "node:test";
import * as agent from "../src/runner/pick-agent.ts";
import * as engine from "../src/runner/pick-engine.ts";

test("pick-agent реэкспортирует то же, что pick-engine", () => {
  assert.equal(agent.engineLoadShare, engine.engineLoadShare);
  assert.equal(agent.engineInstalled, engine.engineInstalled);
  assert.equal(agent.RETRY_NOTE_PREFIX, engine.RETRY_NOTE_PREFIX);
  assert.equal(agent.retryEngineOrder, engine.retryEngineOrder);
  assert.equal(agent.engineHasModel, engine.engineHasModel);
  assert.equal(agent.firstUsableEngine, engine.firstUsableEngine);
});
