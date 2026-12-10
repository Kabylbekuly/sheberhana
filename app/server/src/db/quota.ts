import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_ENGINE_LIMIT,
  EMPTY_ENGINE_LIMITS,
  EngineLimitHitSchema,
  EngineLimitsSchema,
  QUOTA_ENGINES,
  QuotaSchema,
  worstLevel,
} from "@sheberhana/shared";
import type { EngineLimit, EngineLimitHit, EngineLimits, EngineQuota, Quota } from "@sheberhana/shared";
import type { LimitWindow } from "@sheberhana/shared";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { addDays, currentWindow, period, weekBounds } from "../quota/compute.ts";
import { WEEK_HOURS, runPercents, snapshotBounds, withPercent } from "../quota/percent.ts";
import { cachedPlanWindow } from "../quota/plan-cache.ts";
import type { RunPct, WeekSnapshot } from "../quota/percent.ts";
import { getSetting, setSetting } from "./settings.ts";

const LIMITS_KEY = "engine_limits";
const HIT_PREFIX = "engine_limit_hit.";
/** default — прежний ключ engine_limit_hit.<engine>; другой аккаунт — engine_limit_hit.<engine>@<id> (не пересекается: в id нет «@»). */
const hitKey = (engine: string, account: string = DEFAULT_ACCOUNT_ID) =>
  account === DEFAULT_ACCOUNT_ID ? `${HIT_PREFIX}${engine}` : `${HIT_PREFIX}${engine}@${account}`;
/** Сколько суток истории берём, чтобы восстановить цепочку окон. */
const WINDOW_HISTORY_DAYS = 8;
const TOKENS = "(u.input + u.output + u.cache_read + u.cache_write)";

function parseJson<T>(raw: string | undefined, schema: { safeParse(v: unknown): { success: boolean; data?: T } }): T | undefined {
  if (raw === undefined) return undefined;
  try {
    const r = schema.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** Лимиты движков; нет строки, битый JSON или не схема — пусто. */
export function getEngineLimits(db: DatabaseSync): EngineLimits {
  return parseJson<EngineLimits>(getSetting(db, LIMITS_KEY), EngineLimitsSchema) ?? EMPTY_ENGINE_LIMITS;
}

export function setEngineLimits(db: DatabaseSync, l: EngineLimits): void {
  setSetting(db, LIMITS_KEY, JSON.stringify(EngineLimitsSchema.parse(l)));
}

/** Лимит движка: заданный владельцем или по умолчанию. */
export function engineLimit(db: DatabaseSync, engine: string): EngineLimit {
  return getEngineLimits(db).engines[engine] ?? DEFAULT_ENGINE_LIMIT;
}

/** Последний отказ движка по лимиту; новый перезаписывает старый. */
export function setLimitHit(db: DatabaseSync, hit: EngineLimitHit): void {
  const h = EngineLimitHitSchema.parse(hit);
  setSetting(db, hitKey(h.engine, h.account_id), JSON.stringify(h));
}

/** Снять отказ движка (вход восстановлен). */
export function clearLimitHit(db: DatabaseSync, engine: string, account: string = DEFAULT_ACCOUNT_ID): void {
  db.prepare("DELETE FROM settings WHERE key = ?").run(hitKey(engine, account));
}

export function getLimitHit(db: DatabaseSync, engine: string, account: string = DEFAULT_ACCOUNT_ID): EngineLimitHit | undefined {
  return parseJson<EngineLimitHit>(getSetting(db, hitKey(engine, account)), EngineLimitHitSchema);
}

/** Все сохранённые отказы (битые пропускаются), по порядку `time` от новых. */
export function listLimitHits(db: DatabaseSync): EngineLimitHit[] {
  const rows = db.prepare("SELECT key, value FROM settings WHERE substr(key, 1, ?) = ? ORDER BY key").all(HIT_PREFIX.length, HIT_PREFIX);
  const hits: EngineLimitHit[] = [];
  for (const row of rows) {
    const h = parseJson<EngineLimitHit>(String(row.value), EngineLimitHitSchema);
    if (h) hits.push(h);
  }
  return hits.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

/** Отказы, которые ещё действуют: until > now. */
export function activeLimitHits(db: DatabaseSync, now: Date = new Date()): EngineLimitHit[] {
  const n = nowSecond(now);
  return listLimitHits(db).filter((h) => h.until > n);
}

/** Моменты запусков движка (включая планирование) с `from`, по возрастанию. */
export function engineRunStarts(db: DatabaseSync, engine: string, from: string, account: string = DEFAULT_ACCOUNT_ID): string[] {
  return db
    .prepare("SELECT started FROM runs WHERE engine = ? AND account_id = ? AND started >= ? ORDER BY started, id")
    .all(engine, account, from)
    .map((r) => String(r.started));
}

/** Расход движка по запускам с `since`; запуск без usage расхода не добавляет. */
export function engineSpentSince(
  db: DatabaseSync,
  engine: string,
  since: string,
  account: string = DEFAULT_ACCOUNT_ID,
): { tokens: number; cost_usd: number } {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(${TOKENS}), 0) AS tokens, COALESCE(SUM(u.cost_usd), 0) AS cost_usd
       FROM runs r LEFT JOIN usage u ON u.run_id = r.id
       WHERE r.engine = ? AND r.account_id = ? AND r.started >= ?`,
    )
    .get(engine, account, since) as { tokens: number; cost_usd: number };
  return { tokens: Number(row.tokens), cost_usd: Number(row.cost_usd) };
}

/**
 * Снимок движка из потока (`limit_status`): окна с утилизацией 0..1 и временем сброса.
 * Вызывается для каждого такого события запуска; run_id — запуск, пришедший с событием.
 */
export function saveLimitSnapshots(db: DatabaseSync, engine: string, runId: number | null, windows: LimitWindow[], time: string, account: string = DEFAULT_ACCOUNT_ID): void {
  const stmt = db.prepare(
    "INSERT INTO limit_snapshots (engine, window, utilization, resets_at, time, run_id, account_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const w of windows) stmt.run(engine, w.window, w.utilization, w.resets_at, time, runId, account);
}

/** Последний снимок окна, которое ещё не сброшено (resets_at > now); нет — null. */
export function latestWindowSnapshot(
  db: DatabaseSync,
  engine: string,
  window: string,
  now: string,
  account: string = DEFAULT_ACCOUNT_ID,
): { resets_at: string; utilization: number } | null {
  const row = db
    .prepare(
      "SELECT resets_at, utilization FROM limit_snapshots WHERE engine = ? AND account_id = ? AND window = ? AND resets_at > ? ORDER BY time DESC, id DESC LIMIT 1",
    )
    .get(engine, account, window, now);
  return row ? { resets_at: String(row.resets_at), utilization: Number(row.utilization) } : null;
}

/**
 * Самая загруженная доля окон лимита движка, 0..1: по последнему снимку каждого окна, если окно ещё не сброшено
 * (resets_at > now). Снимков нет (их шлёт только claude) — 0.
 */
export function engineLimitShare(db: DatabaseSync, engine: string, now: string, account: string = DEFAULT_ACCOUNT_ID): number {
  const row = db
    .prepare(
      `SELECT MAX(s.utilization) AS u FROM limit_snapshots s
        WHERE s.engine = ? AND s.account_id = ? AND s.resets_at > ?
          AND s.id = (SELECT s2.id FROM limit_snapshots s2 WHERE s2.engine = s.engine AND s2.account_id = s.account_id AND s2.window = s.window
                      ORDER BY s2.time DESC, s2.id DESC LIMIT 1)`,
    )
    .get(engine, account, now);
  const u = row?.u;
  return typeof u === "number" && Number.isFinite(u) ? Math.min(1, Math.max(0, u)) : 0;
}

/**
 * Недели движка по снимкам недельного окна: по одной на момент сброса, доля — последний снимок этой недели.
 * Нужны для процента запусков (quota/percent.ts) и для недель в прошлом.
 */
export function engineWeekSnapshots(db: DatabaseSync, engine: string, account: string = DEFAULT_ACCOUNT_ID): WeekSnapshot[] {
  return db
    .prepare(
      `SELECT s.resets_at, s.utilization FROM limit_snapshots s
       WHERE s.engine = ? AND s.account_id = ? AND s.window = 'seven_day'
         AND s.id = (SELECT s2.id FROM limit_snapshots s2
                     WHERE s2.engine = s.engine AND s2.account_id = s.account_id AND s2.window = s.window AND s2.resets_at = s.resets_at
                     ORDER BY s2.time DESC, s2.id DESC LIMIT 1)
       ORDER BY s.resets_at`,
    )
    .all(engine, account)
    .map((r) => {
      const resets = String(r.resets_at);
      return { ...snapshotBounds(resets, WEEK_HOURS), utilization: Number(r.utilization) };
    });
}

/** Процент недельного лимита по каждому запуску с расходом (любой проект и агент): веса — все запуски движка. */
export function runWeekPercents(db: DatabaseSync): Map<number, RunPct> {
  const rows = db
    .prepare("SELECT r.id, r.engine, r.account_id, r.started, u.cost_usd FROM runs r JOIN usage u ON u.run_id = r.id ORDER BY r.id")
    .all();
  const byEngine = new Map<string, { id: number; started: string; cost_usd: number }[]>();
  for (const r of rows) {
    const key = `${String(r.engine)}\0${String(r.account_id)}`;
    const list = byEngine.get(key) ?? [];
    list.push({ id: Number(r.id), started: String(r.started), cost_usd: Number(r.cost_usd) });
    byEngine.set(key, list);
  }
  const out = new Map<number, RunPct>();
  for (const [key, runs] of byEngine) {
    const [engine = "", account = DEFAULT_ACCOUNT_ID] = key.split("\0");
    const pct = runPercents(runs, engineWeekSnapshots(db, engine, account), engineLimit(db, engine).week_usd);
    for (const [id, p] of pct) out.set(id, p);
  }
  return out;
}

function engineQuota(db: DatabaseSync, engine: string, limits: EngineLimits, hits: Map<string, EngineLimitHit>, now: Date): EngineQuota {
  const own = limits.engines[engine];
  const l = own ?? DEFAULT_ENGINE_LIMIT;
  const nowS = nowSecond(now);
  const starts = engineRunStarts(db, engine, nowSecond(addDays(now, -WINDOW_HISTORY_DAYS)));
  const win = currentWindow(starts, l.window_hours, nowS);
  // окно и неделя берут границы и процент у провайдера (claude /usage, журнал codex — plan-cache.ts), затем из снимка
  // потока движка, пока он не сброшен; иначе — по настроенному лимиту. Настоящий процент заменяет оценку и ручную сверку.
  const winSnap = cachedPlanWindow(engine, "five_hour", now) ?? latestWindowSnapshot(db, engine, "five_hour", nowS);
  const winBounds = winSnap ? snapshotBounds(winSnap.resets_at, 5) : win;
  const window = withPercent(period(winBounds, winBounds ? engineSpentSince(db, engine, winBounds.since) : { tokens: 0, cost_usd: 0 }, {
    tokens: l.window_tokens,
    usd: l.window_usd,
  }), winSnap);
  const weekSnap = cachedPlanWindow(engine, "seven_day", now) ?? latestWindowSnapshot(db, engine, "seven_day", nowS);
  const wb = weekSnap ? snapshotBounds(weekSnap.resets_at, WEEK_HOURS) : weekBounds(now, l.week_start);
  const week = withPercent(period(wb, engineSpentSince(db, engine, wb.since), { tokens: l.week_tokens, usd: l.week_usd }), weekSnap);
  const hit = hits.get(engine) ?? null;
  return {
    engine,
    configured: own !== undefined,
    window_hours: l.window_hours,
    window,
    week,
    hit,
    level: worstLevel(window.level, week.level, hit ? "over" : "none"),
  };
}

/** Запас по движкам: сначала QUOTA_ENGINES, затем остальные из настроек по алфавиту. */
export function buildQuota(db: DatabaseSync, now: Date = new Date()): Quota {
  const limits = getEngineLimits(db);
  const hits = new Map<string, EngineLimitHit>();
  for (const h of activeLimitHits(db, now)) if ((h.account_id ?? DEFAULT_ACCOUNT_ID) === DEFAULT_ACCOUNT_ID && !hits.has(h.engine)) hits.set(h.engine, h);
  const fixed: readonly string[] = QUOTA_ENGINES;
  const others = Object.keys(limits.engines)
    .filter((e) => !fixed.includes(e))
    .sort();
  return QuotaSchema.parse({
    now: nowSecond(now),
    engines: [...fixed, ...others].map((e) => engineQuota(db, e, limits, hits, now)),
  });
}
