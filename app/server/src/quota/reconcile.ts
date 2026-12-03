import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { UsageReconcileRowSchema } from "@sheberhana/shared";
import type { UsageReconcile, UsageReconcileRow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { withTx } from "../db/tx.ts";
import { costDrift, readReconcileRows } from "./drift.ts";

/** Сколько последних дней (включая сегодня) сверяем за раз. */
export const RECONCILE_DAYS = 7;
/** `ccusage daily` считает расход Claude Code — сравниваем с запусками движка claude. */
const CCUSAGE_ENGINE = "claude";
const EXEC_TIMEOUT_MS = 120_000;

/** Путь к исполняемому `ccusage` в PATH или null. Через `npx` не скачиваем. */
export function findCcusage(envPath: string | undefined = process.env.PATH): string | null {
  for (const dir of (envPath ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, "ccusage");
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // нет файла или не исполняемый — дальше по PATH
    }
  }
  return null;
}

/** Цена по дням из вывода `ccusage daily --json`: `{ daily: [{ date, totalCost }] }`. Дни с одинаковой датой складываются. */
export function parseCcusageDaily(text: string): Map<string, number> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("ccusage daily --json: вывод не JSON");
  }
  const daily = (data as { daily?: unknown } | null)?.daily;
  if (!Array.isArray(daily)) throw new Error("ccusage daily --json: нет массива daily");
  const out = new Map<string, number>();
  for (const item of daily) {
    const { date, totalCost } = (item ?? {}) as { date?: unknown; totalCost?: unknown };
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (typeof totalCost !== "number" || !Number.isFinite(totalCost) || totalCost < 0) continue;
    out.set(date, (out.get(date) ?? 0) + totalCost);
  }
  return out;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Наш расход движка по дням начала запуска (местное время, как в runs.started) с дня `since` включительно. */
export function ourDailyCost(db: DatabaseSync, engine: string, since: string): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT substr(r.started, 1, 10) AS day, COALESCE(SUM(u.cost_usd), 0) AS cost
       FROM runs r JOIN usage u ON u.run_id = r.id
       WHERE r.engine = ? AND r.started >= ? GROUP BY day`,
    )
    .all(engine, since);
  return new Map(rows.map((r) => [String(r.day), Number(r.cost)]));
}

function round(n: number, digits: number): number {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
}

/** Расхождение в процентах от цены ccusage: (наша − ccusage) / ccusage · 100; у ccusage 0 — null. */
export function diffPct(ours: number, ccusage: number): number | null {
  return ccusage > 0 ? round(((ours - ccusage) / ccusage) * 100, 1) : null;
}

export function listReconcile(db: DatabaseSync): UsageReconcileRow[] {
  // битая строка пропускается с записью в журнал (readReconcileRows), а не роняет GET /api/usage/reconcile
  const rows = db
    .prepare("SELECT day, engine, ours_usd, ccusage_usd, diff_pct, checked FROM usage_reconcile ORDER BY day DESC, engine")
    .all() as Record<string, unknown>[];
  return readReconcileRows(rows).map((r) => UsageReconcileRowSchema.parse(r));
}

/** Последняя сверка была не сегодня (или её не было). */
export function reconcileDue(db: DatabaseSync, now: Date = new Date()): boolean {
  const row = db.prepare("SELECT MAX(checked) AS last FROM usage_reconcile").get() as { last: string | null };
  return row.last === null || row.last.slice(0, 10) < localDay(now);
}

export type RunCcusage = (bin: string, args: string[]) => Promise<string>;

const execCcusage: RunCcusage = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`ccusage: ${String(stderr).trim() || err.message}`));
      else resolve(String(stdout));
    });
  });

export interface ReconcileOptions {
  now?: Date;
  /** PATH для поиска `ccusage`; по умолчанию — process.env.PATH. */
  envPath?: string;
  run?: RunCcusage;
}

/**
 * Сверка: `ccusage daily --json` за последние RECONCILE_DAYS дней против нашего расхода claude за те же дни.
 * Нет `ccusage` в PATH — `{ available: false }`, база не меняется. Ошибка запуска или разбора — исключение.
 */
export function reconcileUsage(db: DatabaseSync, opts: ReconcileOptions = {}): Promise<UsageReconcile> {
  // суточный таймер и POST могут совпасть: второй вызов ждёт идущую сверку, а не запускает ccusage ещё раз
  const running = inFlight.get(db);
  if (running) return running;
  const p = reconcileOnce(db, opts).finally(() => inFlight.delete(db));
  inFlight.set(db, p);
  return p;
}

const inFlight = new WeakMap<DatabaseSync, Promise<UsageReconcile>>();

async function reconcileOnce(db: DatabaseSync, opts: ReconcileOptions): Promise<UsageReconcile> {
  const bin = findCcusage(opts.envPath ?? process.env.PATH);
  if (!bin) return { available: false };
  const now = opts.now ?? new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (RECONCILE_DAYS - 1));
  const since = localDay(start);
  const text = await (opts.run ?? execCcusage)(bin, ["daily", "--json", "--since", since.replaceAll("-", "")]);
  const theirs = parseCcusageDaily(text);
  const ours = ourDailyCost(db, CCUSAGE_ENGINE, since);
  const days = new Set([...theirs.keys(), ...ours.keys()].filter((d) => d >= since));
  const checked = nowSecond(now);
  const upsert = db.prepare(
    `INSERT INTO usage_reconcile (day, engine, ours_usd, ccusage_usd, diff_pct, checked) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, engine) DO UPDATE SET ours_usd = excluded.ours_usd, ccusage_usd = excluded.ccusage_usd,
       diff_pct = excluded.diff_pct, checked = excluded.checked`,
  );
  withTx(db, () => {
    for (const day of days) {
      const o = round(ours.get(day) ?? 0, 6);
      const c = round(theirs.get(day) ?? 0, 6);
      upsert.run(day, CCUSAGE_ENGINE, o, c, diffPct(o, c), checked);
    }
  });
  return { available: true, rows: listReconcile(db), drift: costDrift(db, now) };
}

/** Сохранённые сверки; нет `ccusage` в PATH — `{ available: false }`. */
export function reconcileState(
  db: DatabaseSync,
  envPath: string | undefined = process.env.PATH,
  now: Date = new Date(),
): UsageReconcile {
  if (!findCcusage(envPath)) return { available: false };
  return { available: true, rows: listReconcile(db), drift: costDrift(db, now) };
}
