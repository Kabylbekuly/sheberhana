import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOPILOT_JUDGE_KINDS,
  AUTOPILOT_JUDGE_MIN_CONFIDENCE,
  AUTOPILOT_NEVER,
  AUTOPILOT_NOTIFY_ONLY,
  AttentionKindSchema,
  AutopilotActionKindSchema,
  AutopilotActionSchema,
  AutopilotDecisionSchema,
  AutopilotJudgeSchema,
  AutopilotSettingsSchema,
  UpdateAutopilotSettingsSchema,
} from "../src/index.ts";
import type { AutopilotAction, AutopilotJudge, AutopilotSettings } from "../src/index.ts";

test("AutopilotSettingsSchema.parse({}) включает судью вопросов; явное false сохраняется", () => {
  const empty: AutopilotSettings = AutopilotSettingsSchema.parse({});
  assert.equal(empty.judge_questions, true);
  assert.equal(AutopilotSettingsSchema.parse({ judge_questions: undefined }).judge_questions, true);
  assert.equal(AutopilotSettingsSchema.parse({ judge_questions: true }).judge_questions, true);
  assert.equal(AutopilotSettingsSchema.parse({ judge_questions: false }).judge_questions, false);
  assert.equal(AutopilotSettingsSchema.safeParse({ judge_questions: "yes" }).success, false);
});

test("UpdateAutopilotSettingsSchema принимает judge_questions и отвергает лишние поля", () => {
  assert.deepEqual(UpdateAutopilotSettingsSchema.parse({ judge_questions: true }), { judge_questions: true });
  assert.deepEqual(UpdateAutopilotSettingsSchema.parse({ judge_questions: false, plan_max: 5 }), {
    judge_questions: false,
    plan_max: 5,
  });
  assert.equal(UpdateAutopilotSettingsSchema.safeParse({ judge_questions: 1 }).success, false);
  assert.equal(UpdateAutopilotSettingsSchema.safeParse({ judge_questions: true, extra: 1 }).success, false);
  assert.equal(UpdateAutopilotSettingsSchema.safeParse({ judge_questions: true, disabled_reason: "x" }).success, false);
});

test("AUTOPILOT_NEVER, AUTOPILOT_JUDGE_KINDS и порог уверенности судьи", () => {
  const kinds = new Set<string>(AttentionKindSchema.options);
  assert.deepEqual([...AUTOPILOT_NEVER], ["mcp_request", "budget_stop", "fuse"]);
  assert.deepEqual([...AUTOPILOT_JUDGE_KINDS], ["question"]);
  assert.equal(AUTOPILOT_JUDGE_MIN_CONFIDENCE, 0.7);
  for (const k of AUTOPILOT_JUDGE_KINDS) {
    assert.ok(kinds.has(k), k);
    assert.equal((AUTOPILOT_NEVER as readonly string[]).includes(k), false);
    assert.equal((AUTOPILOT_NOTIFY_ONLY as readonly string[]).includes(k), false);
  }
});

test("AutopilotJudgeSchema: полный и минимальный вид, границы confidence 0..1 и option >= 1", () => {
  const full: AutopilotJudge = AutopilotJudgeSchema.parse({
    question: "Какой формат даты использовать?",
    options: ["ISO", "локальный"],
    answer: "ISO",
    option: 1,
    engine: "codex",
    model: "gpt-6",
    reason: "Согласовано со схемой БД",
    confidence: 0.85,
  });
  assert.equal(full.option, 1);
  assert.equal(full.model, "gpt-6");

  const minimal = AutopilotJudgeSchema.parse({
    question: "Уточни имя файла",
    options: [],
    answer: "judge.ts",
    engine: "claude",
    reason: "По соглашению каталога",
    confidence: 0,
  });
  assert.equal(minimal.option, undefined);
  assert.equal(minimal.model, undefined);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, confidence: 1 }).success, true);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, confidence: -0.01 }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, confidence: 1.01 }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, confidence: Number.NaN }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, option: 0 }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, option: -1 }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, option: 1.5 }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, engine: "Bad Engine" }).success, false);
  assert.equal(AutopilotJudgeSchema.safeParse({ ...minimal, options: "ISO" }).success, false);
});

test("AutopilotActionKindSchema, AutopilotDecisionSchema и AutopilotActionSchema поддерживают судью", () => {
  assert.ok(AutopilotActionKindSchema.options.includes("judge_answer"));

  const decision = AutopilotDecisionSchema.parse({
    action: "judge_answer",
    item_kind: "question",
    item_key: "question:SPR-71-SHARED-JUDGE_STORE:2026-12-07 15:00:00",
    project_id: 1,
    task_id: "SPR-71-SHARED-JUDGE_STORE",
    engine: "codex",
    model: "gpt-6",
    asker_engine: "claude",
    asker_model: "claude-sonnet-5-5",
    reason: "ответ судьи",
  });
  assert.equal(decision.asker_engine, "claude");
  assert.equal(decision.asker_model, "claude-sonnet-5-5");
  assert.equal(
    AutopilotDecisionSchema.safeParse({ ...decision, asker_engine: "BAD" }).success,
    false,
  );

  const baseAction: AutopilotAction = {
    id: 1,
    project_id: 1,
    item_kind: "question",
    action: "judge_answer",
    task_id: "SPR-71-SHARED-JUDGE_STORE",
    plan_id: null,
    question_id: null,
    item_key: "question:SPR-71-SHARED-JUDGE_STORE:2026-12-07 15:00:00",
    text: "судья ответил",
    status: "ok",
    error: "",
    created: "2026-12-07 15:00:00",
    undone_at: null,
    undone_by: null,
    undoable: false,
  };
  assert.equal(AutopilotActionSchema.safeParse(baseAction).success, true);
  assert.equal(AutopilotActionSchema.parse({ ...baseAction, judge: null }).judge, null);
  const judge: AutopilotJudge = {
    question: "Использовать UTC?",
    options: ["Да", "Нет"],
    answer: "Да",
    option: 1,
    engine: "codex",
    reason: "Единый стандарт",
    confidence: 0.9,
  };
  assert.deepEqual(AutopilotActionSchema.parse({ ...baseAction, judge }).judge, judge);
  assert.equal(AutopilotActionSchema.safeParse({ ...baseAction, judge: { ...judge, confidence: 2 } }).success, false);
});
