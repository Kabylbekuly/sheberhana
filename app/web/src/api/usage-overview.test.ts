import { afterEach, expect, test, vi } from "vitest";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { UsageOverviewSchema } from "@sheberhana/shared";
import type { UsageOverview } from "@sheberhana/shared";
import * as api from "./usage.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";
import { UsageSummary } from "../pages/usage/UsageSummary.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const overview: UsageOverview = {
  period: "prev_week",
  total: { runs: 5, tokens: 3000, output: 400, cost_usd: 1.25, seconds: 90, week_pct: 12.5, estimate: true },
  failed: 1,
  limits: [{ engine: "claude", used_pct: 40, left_pct: 60, resets_at: "2026-12-08 00:00:00", source: "engine" }],
  days: [
    { day: "2026-12-01", runs: 3, tokens: 1200, cost_usd: 0.1 + 0.2 },
    { day: "2026-12-02", runs: 2, tokens: 1800, cost_usd: 0.95 },
  ],
  reconcile_available: false,
};

checkCases([
  ["getUsageOverview без параметров", () => api.getUsageOverview(), "GET", "/api/usage/overview", undefined, overview],
  ["getUsageOverview с параметрами", () => api.getUsageOverview(1, 2, "prev_week"), "GET", "/api/usage/overview?project=1&agent=2&period=prev_week", undefined, overview],
  ["getUsageOverview только проект", () => api.getUsageOverview(1), "GET", "/api/usage/overview?project=1", undefined, overview],
  ["getUsageOverview агент без проекта", () => api.getUsageOverview(undefined, 2), "GET", "/api/usage/overview?agent=2", undefined, overview],
  ["getUsageOverview только период", () => api.getUsageOverview(undefined, undefined, "all"), "GET", "/api/usage/overview?period=all", undefined, overview],
]);

test("ответ разбирается UsageOverviewSchema; не по схеме — ошибка", async () => {
  mockApi({ "GET /api/usage/overview": overview });
  await expect(api.getUsageOverview()).resolves.toEqual(UsageOverviewSchema.parse(overview));
  mockApi({ "GET /api/usage/overview": { ...overview, period: "month" } });
  await expect(api.getUsageOverview()).rejects.toThrow();
  mockApi({ "GET /api/usage/overview": { ...overview, days: [{ day: "01.12.2026", runs: 1, tokens: 2, cost_usd: 0.1 }] } });
  await expect(api.getUsageOverview()).rejects.toThrow();
});

test("ключи запросов сводки расхода", () => {
  expect(qk.usageOverview()).toEqual(["usage", "overview"]);
  expect(qk.usageOverview(1)).toEqual(["usage", "overview", 1]);
  expect(qk.usageOverview(undefined, 2)).toEqual(["usage", "overview", "all", "agent", 2]);
  expect(qk.usageOverview(1, 2)).toEqual(["usage", "overview", 1, "agent", 2]);
  expect(qk.usageOverview(1, 2, "prev_week")).toEqual(["usage", "overview", 1, "agent", 2, "period", "prev_week"]);
  expect(qk.usageOverview(undefined, undefined, "all")).toEqual(["usage", "overview", "period", "all"]);
});

test("UsageSummary принимает UsageOverview и рисует секцию с aria-label", () => {
  const { container, unmount } = render(createElement(UsageSummary, { data: overview }));
  const section = container.querySelector("section");
  expect(section?.getAttribute("aria-label")).toBe("Сводка расхода");
  expect(section?.childElementCount).toBeGreaterThan(0);
  unmount();
});
