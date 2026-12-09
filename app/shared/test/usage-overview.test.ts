import { test } from "node:test";
import assert from "node:assert/strict";
import { UsageDaySchema, UsageOverviewSchema } from "../src/index.ts";
import type { UsageDay, UsageOverview } from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(schema.safeParse(v).success, true);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(schema.safeParse(v).success, false);

const day = { day: "2026-12-01", runs: 3, tokens: 1200, cost_usd: 0.1 + 0.2 };

const overview = {
  period: "week",
  total: { runs: 5, tokens: 3000, output: 400, cost_usd: 1.25, seconds: 90, week_pct: 12.5, estimate: true },
  failed: 1,
  limits: [
    { engine: "claude", used_pct: 40, left_pct: 60, resets_at: "2026-12-08 00:00:00", source: "engine" },
    { engine: "codex", used_pct: null, left_pct: null, resets_at: null, source: null },
  ],
  days: [day, { day: "2026-12-02", runs: 2, tokens: 1800, cost_usd: 0.95 }],
  reconcile_available: true,
};

test("UsageOverviewSchema: пример ответа разбирается, поля сохраняются", () => {
  const parsed: UsageOverview = UsageOverviewSchema.parse(overview);
  assert.equal(parsed.period, "week");
  assert.equal(parsed.total.cost_usd, 1.25);
  assert.equal(parsed.total.week_pct, 12.5);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.limits[1]?.used_pct, null);
  assert.equal(parsed.days.length, 2);
  assert.equal(parsed.days[0]?.cost_usd, 0.1 + 0.2);
  assert.equal(parsed.reconcile_available, true);
});

test("UsageOverviewSchema: каждый период принимается, неверный — отказ", () => {
  for (const period of ["week", "prev_week", "all"]) ok(UsageOverviewSchema, { ...overview, period });
  bad(UsageOverviewSchema, { ...overview, period: "month" });
  bad(UsageOverviewSchema, { ...overview, period: "" });
  bad(UsageOverviewSchema, { ...overview, period: undefined });
});

test("UsageOverviewSchema: обязательные поля и границы", () => {
  ok(UsageOverviewSchema, { ...overview, total: { runs: 0, tokens: 0, output: 0, cost_usd: 0, seconds: 0 }, limits: [], days: [], reconcile_available: false });
  bad(UsageOverviewSchema, { ...overview, failed: -1 });
  bad(UsageOverviewSchema, { ...overview, failed: 0.5 });
  bad(UsageOverviewSchema, { ...overview, total: { ...overview.total, cost_usd: -0.01 } });
  bad(UsageOverviewSchema, { ...overview, reconcile_available: "yes" });
  const { limits: _limits, ...withoutLimits } = overview;
  bad(UsageOverviewSchema, withoutLimits);
  const { reconcile_available: _rec, ...withoutReconcile } = overview;
  bad(UsageOverviewSchema, withoutReconcile);
});

test("UsageDaySchema: формат дня и неотрицательные счётчики", () => {
  const parsed: UsageDay = UsageDaySchema.parse(day);
  assert.equal(parsed.day, "2026-12-01");
  bad(UsageDaySchema, { ...day, day: "01.12.2026" });
  bad(UsageDaySchema, { ...day, day: "2026-12-01 10:00:00" });
  bad(UsageDaySchema, { ...day, runs: -1 });
  bad(UsageDaySchema, { ...day, tokens: 1.5 });
  bad(UsageDaySchema, { ...day, cost_usd: -0.5 });
  bad(UsageOverviewSchema, { ...overview, days: [{ ...day, day: "вчера" }] });
});
