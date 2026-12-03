import { quotaLevel } from "@sheberhana/shared";
import type { QuotaPeriod, WeekStart } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

/** Границы периода: местное время «YYYY-MM-DD HH:MM:SS». */
export interface Bounds {
  since: string;
  resets_at: string;
}

/** Местное «YYYY-MM-DD HH:MM:SS» (секунды можно опустить) → Date в местном времени. */
export function parseSecond(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) throw new Error(`Неверное время: ${s}`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
}

export function addHours(s: string, h: number): string {
  return nowSecond(new Date(parseSecond(s).getTime() + h * 3_600_000));
}

/** Сдвиг на целые сутки по местному календарю (переход на летнее время не сбивает часы). */
export function addDays(d: Date, days: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + days);
  return r;
}

/**
 * Текущее окно: окно открывает первый запуск после конца прошлого окна и длится `hours`.
 * `starts` — моменты запусков движка по возрастанию. Окно действует, пока now < его конца.
 */
export function currentWindow(starts: string[], hours: number, now: string): Bounds | null {
  let win: Bounds | null = null;
  for (const s of starts) {
    if (s > now) break;
    if (win === null || s >= win.resets_at) win = { since: s, resets_at: addHours(s, hours) };
  }
  return win !== null && now < win.resets_at ? win : null;
}

/** Неделя: начало — последний момент weekday+time не позже now; сброс — через 7 суток. */
export function weekBounds(now: Date, ws: WeekStart): Bounds {
  const [hh, mm] = ws.time.split(":").map(Number) as [number, number];
  const target = ws.weekday % 7; // 7 (воскресенье) → 0, как у getDay()
  let start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0);
  start = addDays(start, -((now.getDay() - target + 7) % 7));
  if (start.getTime() > now.getTime()) start = addDays(start, -7);
  return { since: nowSecond(start), resets_at: nowSecond(addDays(start, 7)) };
}

export function period(
  bounds: Bounds | null,
  spent: { tokens: number; cost_usd: number },
  limits: { tokens: number | null; usd: number | null },
): QuotaPeriod {
  const shares: number[] = [];
  if (limits.tokens !== null) shares.push(spent.tokens / limits.tokens);
  if (limits.usd !== null) shares.push(spent.cost_usd / limits.usd);
  const share = shares.length ? Math.max(...shares) : null;
  return {
    since: bounds?.since ?? null,
    resets_at: bounds?.resets_at ?? null,
    spent_tokens: spent.tokens,
    spent_usd: spent.cost_usd,
    limit_tokens: limits.tokens,
    limit_usd: limits.usd,
    left_tokens: limits.tokens === null ? null : Math.max(0, limits.tokens - spent.tokens),
    left_usd: limits.usd === null ? null : Math.max(0, limits.usd - spent.cost_usd),
    share,
    level: quotaLevel(share),
  };
}
