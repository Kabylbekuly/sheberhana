import { test } from "node:test";
import assert from "node:assert/strict";
import { RunStepSchema, ServerEventSchema } from "../src/index.ts";

test("run.step supports all step kinds and explicit removal; invalid text/time rejected", () => {
  for (const kind of ["read", "edit", "run", "think", "ask", "other"]) {
    const step = { kind, text: "шаг", at: "2026-11-29 12:00:00" };
    assert.deepEqual(RunStepSchema.parse(step), step);
    assert.equal(RunStepSchema.safeParse({ ...step, text: "a".repeat(81) }).success, false);
    assert.equal(RunStepSchema.safeParse({ ...step, at: "yesterday" }).success, false);
    const event = { type: "run.step", run_id: 1, project_id: 2, task_id: "SPR-1-A-ONE", step };
    assert.deepEqual(ServerEventSchema.parse(event), event);
    assert.deepEqual(ServerEventSchema.parse({ ...event, step: null }), { ...event, step: null });
  }
});
