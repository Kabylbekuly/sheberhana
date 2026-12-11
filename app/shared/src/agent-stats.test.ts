import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentStateTransitionSchema, AgentStatsSchema } from "./index.ts";

const row = { key: "auto-1", work_s: 100, wait_s: 20, idle_s: 5, runs: 3 };

test("AgentStatsSchema разбирает пример ответа", () => {
  const r = AgentStatsSchema.safeParse({
    period: "week",
    by_agent: [row],
    by_engine: [{ ...row, key: "claude" }],
    by_area: [
      { area: "WEB", tasks: 4, done_tasks: 3, no_return_tasks: 2, no_return_share: 0.5, avg_cost_usd: 1.2 },
      { area: "SHARED", tasks: 0, done_tasks: 0, no_return_tasks: 0, no_return_share: null, avg_cost_usd: null },
    ],
  });
  assert.equal(r.success, true);
});

test("переход: разбирает верное, отклоняет неверное состояние", () => {
  const ok = { run_id: 1, state: "permission", at: "2026-12-11 10:00:00" };
  assert.equal(AgentStateTransitionSchema.safeParse(ok).success, true);
  assert.equal(AgentStateTransitionSchema.safeParse({ ...ok, state: "sleeping" }).success, false);
  assert.equal(AgentStateTransitionSchema.safeParse({ ...ok, at: "вчера" }).success, false);
});

test("сводка отклоняет неверный период", () => {
  assert.equal(AgentStatsSchema.safeParse({ period: "month", by_agent: [], by_engine: [], by_area: [] }).success, false);
});
