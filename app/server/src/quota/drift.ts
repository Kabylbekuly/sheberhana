import type { DatabaseSync } from "node:sqlite";
import { COST_DRIFT_MIN_USD, COST_DRIFT_PCT, CostDriftSchema } from "@sheberhana/shared";
import type { AttentionItem, CostDrift } from "@sheberhana/shared";

/** Максимальный возраст последнего полного дня в сутках: старше 7 дней расхождение не поднимаем. */
const MAX_DRIFT_AGE_DAYS = 7;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function round(n: number, digits: number): number {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
}

/** Битые строки, о которых уже написали в журнал (день, движок, время сверки) — список «Ждёт меня» опрашивается часто. */
const warnedBadRows = new Set<string>();

function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

/**
 * Строки usage_reconcile по схеме, по одной: строка, не прошедшая схему (NULL, текст вместо числа, битое время),
 * пропускается с записью в журнал (один раз на строку) — одна битая строка не роняет сверку и «Ждёт меня».
 */
export function readReconcileRows(rows: Record<string, unknown>[]): CostDrift[] {
  const out: CostDrift[] = [];
  for (const raw of rows) {
    const parsed = CostDriftSchema.safeParse({
      day: raw.day,
      engine: raw.engine,
      ours_usd: num(raw.ours_usd),
      ccusage_usd: num(raw.ccusage_usd),
      diff_pct: num(raw.diff_pct),
      checked: raw.checked,
    });
    if (parsed.success) {
      out.push(parsed.data);
      continue;
    }
    const key = `${String(raw.day)}\u0000${String(raw.engine)}\u0000${String(raw.checked)}`;
    if (!warnedBadRows.has(key)) {
      warnedBadRows.add(key);
      console.error(
        `сверка с ccusage: строка ${String(raw.day)} / ${String(raw.engine)} не читается и пропущена — ` +
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
  }
  return out;
}

function isDrift(row: CostDrift): boolean {
  const absDiff = round(Math.abs(row.ours_usd - row.ccusage_usd), 6);
  if (absDiff < COST_DRIFT_MIN_USD) return false;
  if (row.diff_pct === null) return row.ccusage_usd === 0;
  return Math.abs(row.diff_pct) > COST_DRIFT_PCT;
}

/**
 * Расхождение цены последнего полного дня (самый новый day < сегодня по местному времени и не старше 7 дней):
 * |ours - ccusage| >= $0.50 и (|diff_pct| > 10% или ccusage = 0 с diff_pct = null).
 */
export function costDrift(db: DatabaseSync, now: Date = new Date()): CostDrift | null {
  const today = localDay(now);
  const oldest = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - MAX_DRIFT_AGE_DAYS));
  const rows = db
    .prepare(
      `SELECT day, engine, ours_usd, ccusage_usd, diff_pct, checked
       FROM usage_reconcile
       WHERE day < ? AND day >= ?
       ORDER BY day DESC, engine`,
    )
    .all(today, oldest) as Record<string, unknown>[];
  // битые строки пропущены — последний день берём среди прочитанных
  const valid = readReconcileRows(rows);
  if (valid.length === 0) return null;

  const latestDay = valid[0]!.day;
  for (const row of valid) {
    if (row.day !== latestDay) break;
    if (isDrift(row)) return row;
  }
  return null;
}

function ruDay(day: string): string {
  const [y, m, d] = day.split("-");
  return y && m && d ? `${d}.${m}.${y}` : day;
}

function formatPct(pct: number): string {
  const abs = round(Math.abs(pct), 1);
  const num = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
  return pct > 0 ? `+${num}%` : pct < 0 ? `−${num}%` : "0%";
}

function driftText(d: CostDrift): string {
  const base = `цена ${ruDay(d.day)} расходится с ccusage: у нас $${d.ours_usd.toFixed(2)}, ccusage $${d.ccusage_usd.toFixed(2)}`;
  return d.diff_pct === null ? base : `${base} (${formatPct(d.diff_pct)})`;
}

/** Пункт «Ждёт меня» при расхождении цены последнего полного дня с ccusage; без проекта, при фильтре project пусто. */
export function costDriftItems(db: DatabaseSync, opts: { project?: number; now?: Date } = {}): AttentionItem[] {
  if (opts.project !== undefined) return [];
  const d = costDrift(db, opts.now);
  if (!d) return [];
  return [
    {
      kind: "cost_drift",
      project_id: 0,
      project_name: "",
      task_id: null,
      title: null,
      text: driftText(d),
      time: d.checked,
      who: "ccusage",
      engine: d.engine,
      cost_day: d.day,
      ours_usd: d.ours_usd,
      ccusage_usd: d.ccusage_usd,
      diff_pct: d.diff_pct,
    },
  ];
}
