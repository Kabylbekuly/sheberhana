import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuotaPeriod } from "@sheberhana/shared";
import { runPercents, snapshotBounds, withPercent } from "../src/quota/percent.ts";
import type { PctRun, RunPct, WeekSnapshot } from "../src/quota/percent.ts";

const week = (resets_at: string, utilization: number): WeekSnapshot => ({
  ...snapshotBounds(resets_at, 168),
  utilization,
});

const run = (id: number, started: string, cost_usd: number): PctRun => ({ id, started, cost_usd });

/** Проверка процента с допуском на погрешность плавающей точки. */
function near(p: RunPct | undefined, pct: number | null, estimate: boolean): void {
  assert.ok(p, "запуск есть в результате");
  assert.equal(p.estimate, estimate, "признак оценки");
  if (pct === null) {
    assert.equal(p.pct, null);
    return;
  }
  assert.ok(p.pct !== null && Math.abs(p.pct - pct) < 1e-9, `pct ${p.pct} ≠ ${pct}`);
}

test("snapshotBounds: сброс из снимка, начало — на 7 суток раньше по местному календарю", () => {
  assert.deepEqual(snapshotBounds("2026-12-04 10:00:00", 168), {
    since: "2026-11-27 10:00:00",
    resets_at: "2026-12-04 10:00:00",
  });
  assert.deepEqual(snapshotBounds("2026-11-27 15:00:00", 5), {
    since: "2026-11-27 10:00:00",
    resets_at: "2026-11-27 15:00:00",
  });
});

test("runPercents: ноль запусков — пустой результат", () => {
  assert.equal(runPercents([], [week("2026-12-04 10:00:00", 0.5)], 10).size, 0);
  assert.equal(runPercents([], [], null).size, 0);
});

test("runPercents: процент делится по весу, сумма запусков недели равна доле снимка", () => {
  const weeks = [week("2026-12-04 10:00:00", 0.66)];
  const runs = [
    run(1, "2026-11-28 09:00:00", 3), // Opus
    run(2, "2026-11-29 09:00:00", 1), // Haiku
    run(3, "2026-12-01 09:00:00", 0),
  ];
  const out = runPercents(runs, weeks, 100);
  near(out.get(1), 66 * 0.75, false);
  near(out.get(2), 66 * 0.25, false);
  near(out.get(3), 0, false);
  const sum = [...out.values()].reduce((s, p) => s + (p.pct ?? 0), 0);
  near({ pct: sum, estimate: false }, 66, false);
});

test("runPercents: все веса недели нулевые — проценты нули, без деления на ноль", () => {
  const out = runPercents(
    [run(1, "2026-11-28 09:00:00", 0), run(2, "2026-11-29 09:00:00", -1)],
    [week("2026-12-04 10:00:00", 0.4)],
    50,
  );
  near(out.get(1), 0, false);
  near(out.get(2), 0, false);
});

test("runPercents: несколько недель — каждый запуск относится к своей неделе", () => {
  const weeks = [week("2026-11-27 10:00:00", 0.9), week("2026-12-04 10:00:00", 0.2)];
  const runs = [run(1, "2026-11-20 12:00:00", 2), run(2, "2026-11-26 12:00:00", 2), run(3, "2026-11-30 12:00:00", 1)];
  const out = runPercents(runs, weeks, null);
  // неделя 1 = [11-20 10:00, 11-27 10:00): запуски 1 и 2, веса 2 и 2, U = 90% → по 45%
  near(out.get(1), 45, false);
  near(out.get(2), 45, false);
  // неделя 2 = [11-27 10:00, 12-04 10:00): один запуск, U = 20% → 20%
  near(out.get(3), 20, false);
});

test("runPercents: без снимков — оценка вес / недельный лимит, без лимита — null", () => {
  const runs = [run(1, "2026-11-28 09:00:00", 5)];
  near(runPercents(runs, [], 50).get(1), 10, true);
  near(runPercents(runs, [], null).get(1), null, true);
});

test("runPercents: запуск вне недель снимков считается по оценке, даже если другие — по снимку", () => {
  const weeks = [week("2026-12-04 10:00:00", 0.5)];
  const out = runPercents([run(1, "2026-11-28 09:00:00", 1), run(2, "2026-11-20 09:00:00", 4)], weeks, 40);
  near(out.get(1), 50, false);
  near(out.get(2), 10, true);
});

const base: QuotaPeriod = {
  since: "2026-11-27 10:00:00",
  resets_at: "2026-12-04 10:00:00",
  spent_tokens: 100,
  spent_usd: 4,
  limit_tokens: null,
  limit_usd: 8,
  left_tokens: null,
  left_usd: 4,
  share: 0.5,
  level: "ok",
};

test("withPercent: снимок движка даёт процент и остаток из него", () => {
  const p = withPercent(base, { utilization: 0.66 });
  assert.equal(p.source, "engine");
  near({ pct: p.used_pct ?? null, estimate: false }, 66, false);
  near({ pct: p.left_pct ?? null, estimate: false }, 34, false);
  assert.equal(p.share, 0.66);
  assert.equal(p.level, "ok");
  assert.equal(withPercent(base, { utilization: 0.9 }).level, "warn");
});

test("withPercent: без снимка — оценка по доле настроенного лимита", () => {
  const p = withPercent(base, null);
  assert.equal(p.source, "estimate");
  assert.equal(p.used_pct, 50);
  assert.equal(p.left_pct, 50);
});

test("withPercent: лимит не задан и снимка нет — процентов нет", () => {
  const p = withPercent({ ...base, share: null }, null);
  assert.equal(p.used_pct, null);
  assert.equal(p.left_pct, null);
  assert.equal(p.source, null);
});
