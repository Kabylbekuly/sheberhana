import type { DurationStats } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

// Счёт для метрик чата (rooms/metrics.ts): время, медианы и процентили, отрезки статусов. Без базы.
// Время — строки YYYY-MM-DD HH:MM:SS местного времени, как пишет сервис; secondsBetween — календарные
// секунды; метрики меряют длительности рабочими часами комнаты (workSeconds в metrics-load.ts).

/** Миллисекунды местного времени из YYYY-MM-DD HH:MM:SS (или YYYY-MM-DD — полночь). Кривая строка — NaN. */
export function toMs(time: string): number {
  return Date.parse(time.length === 10 ? `${time}T00:00:00` : time.replace(" ", "T"));
}

export function fromMs(ms: number): string {
  return nowSecond(new Date(ms));
}

/** Секунды между двумя моментами (не меньше 0). */
export function secondsBetween(a: string, b: string): number {
  const d = (toMs(b) - toMs(a)) / 1000;
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/** Процентиль p (0..1) отсортированного по возрастанию списка, с линейной интерполяцией. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Медиана, 90-й процентиль и среднее, с; округление до секунды. */
export function durationStats(values: readonly number[]): DurationStats {
  const s = [...values].sort((a, b) => a - b);
  const round = (v: number | null) => (v === null ? null : Math.round(v));
  return {
    count: s.length,
    median_s: round(percentile(s, 0.5)),
    p90_s: round(percentile(s, 0.9)),
    mean_s: s.length === 0 ? null : Math.round(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

export const median = (values: readonly number[]): number | null => percentile([...values].sort((a, b) => a - b), 0.5);

export interface Range {
  from: string;
  to: string;
}

/** Момент в полуинтервале [from, to). */
export const inRange = (at: string | null | undefined, r: Range): boolean => at !== null && at !== undefined && at >= r.from && at < r.to;

export interface LogEntry {
  from: string;
  to: string;
  at: string;
  who: string;
}

export interface StatusSpan {
  status: string;
  start: string;
  /** null — тема в статусе до сих пор. */
  end: string | null;
}

/**
 * Отрезки статусов темы: от создания в начальном статусе до первого перехода, дальше — от перехода до следующего.
 * Начальный статус — from первой записи истории (если её нет — текущий статус с момента создания).
 */
export function statusSpans(created: string, current: string, log: readonly LogEntry[]): StatusSpan[] {
  if (log.length === 0) return [{ status: current, start: created, end: null }];
  const out: StatusSpan[] = [{ status: log[0]!.from, start: created, end: log[0]!.at }];
  log.forEach((e, i) => out.push({ status: e.to, start: e.at, end: log[i + 1]?.at ?? null }));
  return out;
}

/** Секунды отрезка внутри [r.from, min(r.to, now)); between меряет длительность (метрики — рабочими часами комнаты). */
export function clippedSeconds(span: StatusSpan, r: Range, now: string, between: (a: string, b: string) => number = secondsBetween): number {
  const end = span.end ?? now;
  const lo = span.start > r.from ? span.start : r.from;
  const cap = r.to < now ? r.to : now;
  const hi = end < cap ? end : cap;
  return hi > lo ? between(lo, hi) : 0;
}

/** Первый переход в статус to (в любой момент); нет — undefined. */
export const firstTo = (log: readonly LogEntry[], to: string): LogEntry | undefined => log.find((e) => e.to === to);
