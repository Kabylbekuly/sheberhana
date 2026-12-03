import { quotaLevel } from "@sheberhana/shared";
import type { QuotaPeriod } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { addDays, parseSecond } from "./compute.ts";
import type { Bounds } from "./compute.ts";

/** Длина окон лимита подписки, которые умеем разбирать из снимка (часы). */
export const WINDOW_HOURS: Readonly<Record<string, number>> = { five_hour: 5, seven_day: 168 };
export const WEEK_HOURS = 168;

/** Неделя движка по снимку: доля использования 0..1 на последний снимок перед сбросом (для текущей — последний снимок). */
export interface WeekSnapshot extends Bounds {
  utilization: number;
}

/** Запуск для расчёта: вес — расход в USD (cost_usd). */
export interface PctRun {
  id: number;
  started: string;
  cost_usd: number;
}

export interface RunPct {
  /** Процент недельного лимита (0..100); null — не посчитать (нет снимка и нет лимита). */
  pct: number | null;
  /** Посчитано по оценке, а не по снимку лимита движка. */
  estimate: boolean;
}

/** Границы окна по снимку: сброс — из снимка, начало — на длину окна раньше (сутки — по местному календарю). */
export function snapshotBounds(resetsAt: string, hours: number): Bounds {
  const reset = parseSecond(resetsAt);
  const since = hours % 24 === 0 ? addDays(reset, -hours / 24) : new Date(reset.getTime() - hours * 3_600_000);
  return { since: nowSecond(since), resets_at: resetsAt };
}

/** Вес запуска для делёжки процента: неотрицательный расход в USD. */
function weight(r: PctRun): number {
  return Number.isFinite(r.cost_usd) && r.cost_usd > 0 ? r.cost_usd : 0;
}

/**
 * Процент недельного лимита по запускам одного движка.
 * Запуск недели W (есть снимок) получает pct = U × вес / Σ весов запусков W, U — доля снимка в процентах;
 * сумма по запускам недели равна U. Если в W все веса нулевые — pct 0 у каждого.
 * Запуск вне снимков — оценка: вес / недельный лимит в USD; без лимита — null.
 */
export function runPercents(runs: PctRun[], weeks: WeekSnapshot[], limitUsd: number | null): Map<number, RunPct> {
  const weekOf = new Map<number, WeekSnapshot | null>();
  const sums = new Map<WeekSnapshot, number>();
  for (const r of runs) {
    const w = weeks.find((x) => r.started >= x.since && r.started < x.resets_at) ?? null;
    weekOf.set(r.id, w);
    if (w) sums.set(w, (sums.get(w) ?? 0) + weight(r));
  }
  const out = new Map<number, RunPct>();
  for (const r of runs) {
    const w = weekOf.get(r.id) ?? null;
    if (w) {
      const total = sums.get(w) ?? 0;
      out.set(r.id, { pct: total > 0 ? (w.utilization * 100 * weight(r)) / total : 0, estimate: false });
    } else {
      out.set(r.id, { pct: limitUsd === null ? null : (weight(r) / limitUsd) * 100, estimate: true });
    }
  }
  return out;
}

/**
 * Проценты окна периода: при снимке движка — доля и остаток из снимка (source engine);
 * иначе — доля по настроенному лимиту (source estimate), если лимит задан.
 */
export function withPercent(p: QuotaPeriod, snap: { utilization: number } | null): QuotaPeriod {
  if (snap) {
    const used = snap.utilization * 100;
    return { ...p, share: snap.utilization, level: quotaLevel(snap.utilization), used_pct: used, left_pct: Math.max(0, 100 - used), source: "engine" };
  }
  if (p.share === null) return { ...p, used_pct: null, left_pct: null, source: null };
  const used = p.share * 100;
  return { ...p, used_pct: used, left_pct: Math.max(0, 100 - used), source: "estimate" };
}
