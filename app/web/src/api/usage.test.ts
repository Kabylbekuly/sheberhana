import { afterEach, expect, test, vi } from "vitest";
import * as api from "./usage.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const usage = { total: { runs: 1, tokens: 10, output: 2, cost_usd: 0.1, seconds: 5 }, failed: 0, rows: [] };
const reconcile = {
  available: true,
  rows: [
    {
      day: "2026-11-29",
      engine: "claude",
      ours_usd: 1.25,
      ccusage_usd: 1.0,
      diff_pct: 25,
      checked: "2026-11-29 12:00:00",
    },
  ],
};

checkCases([
  ["getUsage", () => api.getUsage("task", 1), "GET", "/api/usage?by=task&project=1", undefined, usage],
  ["getUsage agent", () => api.getUsage("day", 1, 3), "GET", "/api/usage?by=day&project=1&agent=3", undefined, usage],
  ["getUsage период", () => api.getUsage("feature", 1, undefined, "prev_week"), "GET", "/api/usage?by=feature&project=1&period=prev_week", undefined, usage],
  ["getUsage agent без проекта", () => api.getUsage("day", undefined, 3), "GET", "/api/usage?by=day&agent=3", undefined, usage],
  ["getUsageReconcile", () => api.getUsageReconcile(), "GET", "/api/usage/reconcile", undefined, reconcile],
  ["getUsageReconcile недоступен", () => api.getUsageReconcile(), "GET", "/api/usage/reconcile", undefined, { available: false }],
  ["reconcileUsage", () => api.reconcileUsage(), "POST", "/api/usage/reconcile", undefined, reconcile],
]);

test("ключи запросов расхода", () => {
  expect(qk.usage("day")).toEqual(["usage", "day"]);
  expect(qk.usage("day", 1)).toEqual(["usage", "day", 1]);
  expect(qk.usage("day", undefined, 3)).toEqual(["usage", "day", "all", "agent", 3]);
  expect(qk.usage("day", 1, 3)).toEqual(["usage", "day", 1, "agent", 3]);
  expect(qk.usage("day", undefined, undefined, "all")).toEqual(["usage", "day", "period", "all"]);
  expect(qk.complexityUsage()).toEqual(["usage", "complexity", "all"]);
  expect(qk.complexityUsage(2)).toEqual(["usage", "complexity", 2]);
  expect(qk.usageReconcile()).toEqual(["usage", "reconcile"]);
});
