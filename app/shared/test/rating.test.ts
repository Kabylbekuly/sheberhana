import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentRatingSchema,
  ApproveSchema,
  RateTaskSchema,
  RatingRowSchema,
  STARS_MEANING,
  StarsSchema,
  TaskRatingSchema,
} from "../src/index.ts";

test("звёзды: целое 1–5, у каждой — смысл", () => {
  for (const n of [1, 2, 3, 4, 5]) assert.equal(StarsSchema.safeParse(n).success, true);
  for (const n of [0, 6, 2.5, "3"]) assert.equal(StarsSchema.safeParse(n).success, false);
  assert.deepEqual(Object.keys(STARS_MEANING).sort(), ["1", "2", "3", "4", "5"]);
  assert.equal(STARS_MEANING[5], "сделано чисто, ничего не поправить");
});

test("одобрение: звёзды необязательны; без них — как раньше", () => {
  assert.deepEqual(ApproveSchema.parse({ agent: "rev-1" }), { agent: "rev-1" });
  assert.deepEqual(ApproveSchema.parse({ agent: "rev-1", text: "ок", stars: 4 }), { agent: "rev-1", text: "ок", stars: 4 });
  assert.equal(ApproveSchema.safeParse({ agent: "rev-1", stars: 0 }).success, false);
  assert.equal(RateTaskSchema.safeParse({ stars: 5 }).success, true);
  assert.equal(RateTaskSchema.safeParse({}).success, false);
});

test("оценка задачи и строка рейтинга", () => {
  const r = TaskRatingSchema.parse({
    id: 1,
    project_id: 1,
    task_id: "SPR-1-SERVER-ONE",
    by_kind: "owner",
    by_name: "owner",
    stars: 5,
    text: "",
    time: "2026-11-26 10:00:00",
    agent_id: null,
    engine: "claude",
    model: "claude-sonnet-5-5",
  });
  assert.equal(r.by_kind, "owner");
  assert.equal(TaskRatingSchema.safeParse({ ...r, by_kind: "lead" }).success, false);
  const stats = {
    tasks: 2,
    first_time: 1,
    avg_returns: 0.5,
    holds: 0,
    check_failed: 1,
    avg_seconds: 120,
    avg_cost_usd: 0.4,
    owner_stars: 4.5,
    owner_count: 2,
    reviewer_stars: null,
    reviewer_count: 0,
  };
  const row = RatingRowSchema.parse({
    ...stats,
    key: "model:claude:claude-sonnet-5-5",
    kind: "model",
    agent_id: null,
    label: "Sonnet (без агента)",
    role: null,
    role_title: null,
    engine: "claude",
    model: "claude-sonnet-5-5",
    model_name: "Sonnet",
    by_complexity: { normal: stats },
  });
  assert.equal(AgentRatingSchema.safeParse({ row, tasks: [] }).success, true);
});
