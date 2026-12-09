import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOPILOT_HOLD_KINDS,
  AUTOPILOT_NEVER,
  AUTOPILOT_NOTIFY_ONLY,
  AUTOPILOT_WHO,
  AttentionKindSchema,
  AutopilotActionKindSchema,
  AutopilotActionSchema,
  AutopilotDecisionSchema,
  AutopilotSettingsSchema,
  DEFAULT_AUTOPILOT_HOURLY_MAX,
  DEFAULT_AUTOPILOT_PLAN_MAX,
  UpdateAutopilotSettingsSchema,
} from "../src/index.ts";

test("умолчания: пустая настройка — выключен, 8 планов, 20 действий в час, судья вопросов включён", () => {
  assert.equal(DEFAULT_AUTOPILOT_PLAN_MAX, 8);
  assert.equal(DEFAULT_AUTOPILOT_HOURLY_MAX, 20);
  assert.deepEqual(AutopilotSettingsSchema.parse({}), { enabled: false, plan_max: 8, hourly_max: 20, disabled_reason: "", judge_questions: true });
  assert.equal(AUTOPILOT_WHO, "autopilot");
});

test("границы plan_max 1..50 и hourly_max 1..100, только целые", () => {
  for (const [field, lo, hi] of [["plan_max", 1, 50], ["hourly_max", 1, 100]] as const) {
    for (const schema of [AutopilotSettingsSchema, UpdateAutopilotSettingsSchema]) {
      assert.equal(schema.safeParse({ [field]: lo }).success, true, `${field}=${lo}`);
      assert.equal(schema.safeParse({ [field]: hi }).success, true, `${field}=${hi}`);
      assert.equal(schema.safeParse({ [field]: lo - 1 }).success, false, `${field}=${lo - 1}`);
      assert.equal(schema.safeParse({ [field]: hi + 1 }).success, false, `${field}=${hi + 1}`);
      assert.equal(schema.safeParse({ [field]: 2.5 }).success, false, `${field}=2.5`);
    }
  }
});

test("правка: все поля необязательны, disabled_reason не принимается", () => {
  assert.deepEqual(UpdateAutopilotSettingsSchema.parse({}), {});
  assert.deepEqual(UpdateAutopilotSettingsSchema.parse({ enabled: true }), { enabled: true });
  assert.equal(UpdateAutopilotSettingsSchema.safeParse({ disabled_reason: "x" }).success, false);
});

test("AUTOPILOT_NEVER и AUTOPILOT_NOTIFY_ONLY — виды «Ждёт меня», не пересекаются", () => {
  const kinds = new Set<string>(AttentionKindSchema.options);
  assert.deepEqual([...AUTOPILOT_NEVER], ["mcp_request", "budget_stop", "fuse"]);
  assert.deepEqual([...AUTOPILOT_NOTIFY_ONLY], ["run_silent", "engine_limit", "cost_drift"]);
  for (const k of [...AUTOPILOT_NEVER, ...AUTOPILOT_NOTIFY_ONLY]) assert.ok(kinds.has(k), k);
  assert.equal(AUTOPILOT_NEVER.filter((k) => (AUTOPILOT_NOTIFY_ONLY as readonly string[]).includes(k)).length, 0);
});

test("виды действий автопилота", () => {
  assert.deepEqual(AutopilotActionKindSchema.options, [
    "answer_kb_question",
    "approve_plan",
    "merge",
    "approve_merge",
    "retry_strong",
    "return_to_source",
    "retry_fallback",
    "switch_to_claude",
    "judge_answer",
    "judge_permission",
    "retry_env",
    "repair_env",
    "rewrite_card",
    "recheck_sandbox",
    "close_owner_todo",
  ]);
});

test("AUTOPILOT_HOLD_KINDS — виды пауз «Ждёт меня», не пересекаются с NEVER и NOTIFY_ONLY", () => {
  const kinds = new Set<string>(AttentionKindSchema.options);
  assert.deepEqual([...AUTOPILOT_HOLD_KINDS], ["question", "hold", "stalled", "check_failed"]);
  for (const k of AUTOPILOT_HOLD_KINDS) {
    assert.ok(kinds.has(k), k);
    assert.equal((AUTOPILOT_NEVER as readonly string[]).includes(k), false);
    assert.equal((AUTOPILOT_NOTIFY_ONLY as readonly string[]).includes(k), false);
  }
});

test("решение: обязательные поля, вид пункта из «Ждёт меня», необязательные ссылки", () => {
  const base = { action: "approve_plan", item_kind: "plan_ready", item_key: "plan_ready:3", project_id: 1, reason: "план мал" };
  assert.deepEqual(AutopilotDecisionSchema.parse({ ...base, plan_id: 3 }), { ...base, plan_id: 3 });
  assert.equal(AutopilotDecisionSchema.safeParse({ ...base, item_kind: "nope" }).success, false);
  assert.equal(AutopilotDecisionSchema.safeParse({ ...base, action: "delete_all" }).success, false);
  assert.equal(AutopilotDecisionSchema.safeParse({ ...base, item_key: "" }).success, false);
  const { reason: _reason, ...noReason } = base;
  assert.equal(AutopilotDecisionSchema.safeParse(noReason).success, false);
  assert.equal(AutopilotDecisionSchema.safeParse({ ...base, task_id: "не id" }).success, false);
  assert.equal(
    AutopilotDecisionSchema.safeParse({ ...base, action: "return_to_source", source_task_id: "SPR-1-SERVER-X", task_id: "SPR-2-SERVER-Y", engine: "claude", model: "opus" }).success,
    true,
  );
});

test("запись журнала: даты с секундами, nullable ссылки, статус ok|failed", () => {
  const row = {
    id: 1,
    project_id: 1,
    item_kind: "unmerged",
    action: "merge",
    task_id: null,
    plan_id: null,
    question_id: null,
    item_key: "unmerged:SPR-1-SERVER-X",
    text: "",
    status: "ok",
    error: "",
    created: "2026-12-02 10:00:00",
    undone_at: null,
    undone_by: null,
    undoable: false,
  };
  assert.equal(AutopilotActionSchema.safeParse(row).success, true);
  assert.equal(AutopilotActionSchema.safeParse({ ...row, status: "review" }).success, false);
  assert.equal(AutopilotActionSchema.safeParse({ ...row, created: "2026-12-02 10:00" }).success, false);
  assert.equal(AutopilotActionSchema.safeParse({ ...row, undoable: undefined }).success, false);
});
