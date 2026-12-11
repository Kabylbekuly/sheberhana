import { test } from "node:test";
import assert from "node:assert/strict";
import {
  StartExamSchema,
  StartExamSeriesSchema,
  ExamSchema,
  ModelAreaReportSchema,
  RuleProposalSchema,
  ApplyRuleProposalSchema,
  EXAM_SIZE_MIN,
  EXAM_DEFAULT_BUDGET_USD,
} from "./index.ts";

test("StartExam: area необязательна, нижний регистр отвергается", () => {
  assert.equal(StartExamSchema.safeParse({ engine: "claude", model: "m", size: 5 }).success, true);
  assert.equal(StartExamSchema.safeParse({ engine: "claude", model: "m", size: 5, area: "WEB_UI" }).success, true);
  assert.equal(StartExamSchema.safeParse({ engine: "claude", model: "m", size: 5, area: "web" }).success, false);
});

test("StartExamSeries: значения по умолчанию, пустой models и нижний регистр отвергаются", () => {
  const r = StartExamSeriesSchema.parse({ models: [{ engine: "claude", model: "m" }] });
  assert.equal(r.size, EXAM_SIZE_MIN);
  assert.equal(r.budget_usd, EXAM_DEFAULT_BUDGET_USD);
  assert.equal(StartExamSeriesSchema.safeParse({ models: [] }).success, false);
  const m = { engine: "claude", model: "m" };
  assert.equal(StartExamSeriesSchema.safeParse({ models: [m], areas: ["web"] }).success, false);
  assert.equal(StartExamSeriesSchema.safeParse({ models: Array(7).fill(m) }).success, false);
});

test("Exam: старые данные без area и series_id разбираются без значения", () => {
  const r = ExamSchema.parse({
    id: 1, project_id: 1, engine: "claude", model: "m", size: 5, complexity: null, budget_usd: 10,
    status: "finished", reason: "", cost_usd: 0, started: "2026-12-01 10:00:00", finished: null,
    items: [], summary: [],
  });
  assert.ok(r.area == null);
  assert.ok(r.series_id == null);
});

test("ModelAreaReport и предложения правил разбираются", () => {
  assert.equal(
    ModelAreaReportSchema.safeParse([
      { area: "WEB", engine: "claude", model: "m", exam: null, real: { tasks: 3, avg_returns: 0.5, avg_cost_usd: 1, avg_seconds: 60 } },
    ]).success,
    true,
  );
  assert.equal(RuleProposalSchema.safeParse({ area: "WEB", engine: "claude", model: "m", current: null, reason: "лучше" }).success, true);
  assert.equal(ApplyRuleProposalSchema.safeParse({ area: "web", engine: "claude", model: "m" }).success, false);
});
