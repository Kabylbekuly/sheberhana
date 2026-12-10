import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_ACCOUNT_ID, DEFAULT_PLAN_THRESHOLD_PCT, PLAN_ENGINES, PlanUsageSchema } from "@sheberhana/shared";
import type { EngineLimitHit, PlanProvider, PlanStats, PlanUsage, PlanWindow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { clearLimitHit, getLimitHit, latestWindowSnapshot } from "../db/quota.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { codexWindows } from "./plan-codex.ts";
import { accountKey, configuredAccounts, ensurePlanUsage, planCache, planUsageRefreshing } from "./plan-cache.ts";
import type { Raw } from "./plan-cache.ts";

/**
 * Сводка лимитов подписок (GET /api/plan-usage, строка состояния сайта, выбор агента). Цифры — от провайдера:
 * Claude — `claude -p /usage`, при неудаче — последнее событие лимита из потока наших запусков (limit_snapshots);
 * Codex — журналы сессий. Сырые ответы кэшируются на PLAN_TTL_MS; окна собираются при каждом ответе (дёшево),
 * поэтому сброс окна виден сразу.
 */

/** Для выбора агента: старше — обновить в фоне, а решать по тому, что есть. */
export const PLAN_PICK_STALE_MS = 10 * 60_000;
/** За сколько дней плитки «Расхода». */
export const PLAN_STATS_DAYS = 7;
export const PLAN_THRESHOLD_KEY = "plan_usage_threshold";

/** Окна, ещё не сброшенные к `now` (без времени сброса — считаются действующими). */
function live(windows: PlanWindow[], nowS: string): PlanWindow[] {
  return windows.filter((w) => w.resets_at === null || w.resets_at > nowS);
}

function provider(engine: string, windows: PlanWindow[], extra: Partial<PlanProvider> & { status?: PlanProvider["status"] }): PlanProvider {
  const max = windows.length > 0 ? Math.max(...windows.map((w) => w.used_pct)) : null;
  return {
    engine,
    status: extra.status ?? (windows.length > 0 ? "ok" : "none"),
    windows,
    max_pct: max,
    as_of: extra.as_of ?? null,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.plan ? { plan: extra.plan } : {}),
  };
}

/** Окна Claude из потока наших запусков (rate_limit_event), ещё не сброшенные. */
function claudeStreamWindows(db: DatabaseSync, nowS: string, account: string = DEFAULT_ACCOUNT_ID): { windows: PlanWindow[]; as_of: string | null } {
  const windows: PlanWindow[] = [];
  let asOf: string | null = null;
  for (const [id, minutes] of [["five_hour", 300], ["seven_day", 10080]] as const) {
    const s = latestWindowSnapshot(db, "claude", id, nowS, account);
    if (!s) continue;
    windows.push({ id, minutes, used_pct: s.utilization * 100, resets_at: s.resets_at, source: "stream" });
    const row = db
      .prepare("SELECT MAX(time) AS t FROM limit_snapshots WHERE engine = 'claude' AND account_id = ? AND window = ? AND resets_at = ?")
      .get(account, id, s.resets_at) as { t: string | null } | undefined;
    if (row?.t && (asOf === null || row.t > asOf)) asOf = row.t;
  }
  return { windows, as_of: asOf };
}

function claudeProvider(db: DatabaseSync, raw: Raw | null, nowS: string, account: string = DEFAULT_ACCOUNT_ID): PlanProvider {
  const stream = claudeStreamWindows(db, nowS, account);
  // свой ответ аккаунта и своё время: чужой сбой или чужие цифры сюда не попадают
  const acc = account === DEFAULT_ACCOUNT_ID ? null : (raw?.accounts?.[accountKey("claude", account)] ?? null);
  const cli = account === DEFAULT_ACCOUNT_ID ? (raw?.claude ?? null) : (acc?.claude ?? null);
  const known = account === DEFAULT_ACCOUNT_ID ? raw !== null : acc !== null;
  const fetched = account === DEFAULT_ACCOUNT_ID ? (raw ? nowSecond(new Date(raw.at)) : null) : acc ? nowSecond(new Date(acc.at)) : null;
  if (cli && cli.windows.length > 0) {
    const windows = live(cli.windows, nowS);
    // /usage не печатает окно 5 часов, пока в нём нет расхода: берём его из потока, если есть
    for (const w of stream.windows) if (!windows.some((x) => x.id === w.id)) windows.push(w);
    return provider("claude", windows, { as_of: fetched });
  }
  const why = cli?.error ?? cli?.reason ?? (known ? undefined : "сводка ещё не собиралась — нажмите «Обновить»");
  if (stream.windows.length > 0) {
    return provider("claude", stream.windows, { as_of: stream.as_of, ...(why ? { reason: `${why}; цифры — из последнего запуска` } : {}) });
  }
  return provider("claude", [], {
    status: cli?.error ? "error" : "none",
    reason: why ?? "Claude не сообщил лимит",
  });
}

function codexProvider(raw: Raw | null, now: Date, account: string = DEFAULT_ACCOUNT_ID): PlanProvider {
  const acc = account === DEFAULT_ACCOUNT_ID ? null : (raw?.accounts?.[accountKey("codex", account)] ?? null);
  const c = account === DEFAULT_ACCOUNT_ID ? (raw?.codex ?? null) : (acc?.codex ?? null);
  const known = account === DEFAULT_ACCOUNT_ID ? raw !== null : acc !== null;
  if (!c) return provider("codex", [], { reason: known ? "журналы codex не настроены" : "сводка ещё не собиралась — нажмите «Обновить»" });
  if (c.error) return provider("codex", [], { status: "error", reason: `журналы codex не читаются: ${c.error}` });
  if (!c.limits) return provider("codex", [], { reason: "в журналах codex нет сведений о лимите — запустите codex хотя бы раз" });
  const windows = codexWindows(c.limits, now);
  const reset = windows.some((w) => w.resets_at === null && w.used_pct === 0);
  return provider("codex", windows, {
    as_of: c.limits.time,
    ...(c.limits.plan ? { plan: c.limits.plan } : {}),
    ...(reset ? { reason: "окно сброшено, после сброса codex не запускался" } : {}),
  });
}

function agyProvider(raw: Raw | null, nowS: string): PlanProvider {
  const a = raw?.agy ?? null;
  const fetched = raw ? nowSecond(new Date(raw.at)) : null;
  if (!a) return provider("antigravity", [], { reason: raw ? "agy /usage не настроен" : "сводка ещё не собиралась — нажмите «Обновить»" });
  if (a.error) return provider("antigravity", [], { status: "error", reason: a.error });
  const windows = live(a.windows, nowS);
  if (windows.length === 0) return provider("antigravity", [], { reason: a.reason ?? "agy не сообщил лимит" });
  return provider("antigravity", windows, { as_of: fetched });
}

/** qwen процента не отдаёт: сводка показывает только, жив ли вход в подписку. */
/** Слетел вход в подписку: окно на 100% без времени сброса — сбросит только вход владельца. */
const AUTH_LOST_WINDOW: PlanWindow = { id: "auth_lost", minutes: null, used_pct: 100, resets_at: null, source: "stream" };

function qwenProvider(raw: Raw | null): PlanProvider {
  const q = raw?.qwen ?? null;
  if (!q) return provider("qwen", [], { reason: "qwen не сообщает лимит подписки" });
  if (q.error) return provider("qwen", [], { status: "error", reason: q.error });
  const asOf = raw ? nowSecond(new Date(raw.at)) : null;
  if (q.state && !q.state.signedIn) {
    // окно на 100%, чтобы выбор агента пропускал qwen, пока владелец не войдёт заново
    return provider("qwen", [AUTH_LOST_WINDOW], {
      status: "error",
      as_of: asOf,
      reason: "вход в подписку qwen слетел: моделей нет, исполнители на qwen не запустятся — выполните в терминале qwen и /auth",
    });
  }
  return provider("qwen", [], { as_of: asOf, reason: "qwen не сообщает процент лимита; вход в подписку в порядке" });
}

/** Проверка входа (plan-auth.ts): слёт или нет CLI — окно auth_lost; null и «вход есть» ничего не добавляют. */
function withAuthProbe(p: PlanProvider, raw: Raw | null, account: string): PlanProvider {
  const a = account === DEFAULT_ACCOUNT_ID ? raw?.auth?.[p.engine as keyof NonNullable<Raw["auth"]>] : undefined;
  if (!a || (a.installed && a.signedIn !== false)) return p;
  if (p.windows.some((w) => w.id === AUTH_LOST_WINDOW.id)) return p;
  const why = a.installed
    ? `вход в подписку ${p.engine} слетел: исполнители на ${p.engine} не запустятся — войдите заново в терминале`
    : `CLI ${p.engine} не установлен: исполнители на ${p.engine} не запустятся`;
  return provider(p.engine, [...p.windows, AUTH_LOST_WINDOW], {
    status: "error",
    as_of: raw ? nowSecond(new Date(raw.at)) : p.as_of,
    reason: p.reason ? `${why}; ${p.reason}` : why,
    ...(p.plan ? { plan: p.plan } : {}),
  });
}

const NO_SOURCE: Record<string, string> = {};

/**
 * Движок отказал запуску по лимиту подписки (engines/limit.ts → setLimitHit), и время сброса ещё не наступило:
 * окно «limit_hit» на 100% до сброса. Так видно и qwen, который процента не отдаёт, а выбор агента пропускает движок.
 */
function withLimitHit(db: DatabaseSync, p: PlanProvider, nowS: string, account: string = DEFAULT_ACCOUNT_ID): PlanProvider {
  const hit = getLimitHit(db, p.engine, account);
  if (!hit || hit.until <= nowS) return p;
  if (hit.kind === "auth") {
    if (!authRestored(p, hit)) return withAuthLost(p, hit);
    // сводка увидела вход позже отказа: снять отказ, чтобы исполнители снова брали движок (worker activeHit)
    clearLimitHit(db, p.engine, account);
    return p;
  }
  if (p.windows.some((w) => w.used_pct >= 100)) return p;
  const w: PlanWindow = { id: "limit_hit", minutes: null, used_pct: 100, resets_at: hit.until, source: "stream" };
  const why = `движок отказал по лимиту ${hit.time.slice(0, 16)}: сброс ${hit.until_known ? "" : "примерно "}${hit.until.slice(0, 16)}`;
  return provider(p.engine, [...p.windows, w], {
    as_of: p.as_of ?? hit.time,
    reason: p.reason ? `${why}; ${p.reason}` : why,
    ...(p.plan ? { plan: p.plan } : {}),
  });
}

/**
 * Запуск отказал из-за слетевшего входа: окно «auth_lost» на 100%, пока сводка не увидит вход позже отказа
 * (as_of провайдера новее отказа и без ошибки) — тогда вход восстановлен.
 */
function authRestored(p: PlanProvider, hit: EngineLimitHit): boolean {
  return p.status !== "error" && p.as_of !== null && p.as_of > hit.time;
}

function withAuthLost(p: PlanProvider, hit: EngineLimitHit): PlanProvider {
  if (p.windows.some((w) => w.id === AUTH_LOST_WINDOW.id)) return p;
  const why = `вход в подписку слетел ${hit.time.slice(0, 16)}: запуски на ${p.engine} отказывают — войдите заново`;
  return provider(p.engine, [...p.windows, AUTH_LOST_WINDOW], {
    status: "error",
    as_of: p.as_of ?? hit.time,
    reason: p.reason ? `${why}; ${p.reason}` : why,
    ...(p.plan ? { plan: p.plan } : {}),
  });
}

/** Аккаунт — строка сводки: default без account_id (прежний ответ), остальные с техническим именем. */
interface Slot {
  engine: string;
  account: string;
  label?: string;
}

function slots(): Slot[] {
  const extra = configuredAccounts();
  const out: Slot[] = [];
  for (const e of PLAN_ENGINES) {
    out.push({ engine: e, account: DEFAULT_ACCOUNT_ID });
    for (const a of extra) if (a.engine === e) out.push({ engine: e, account: a.account_id, label: a.label });
  }
  return out;
}

function providerFor(db: DatabaseSync, slot: Slot, now: Date): PlanProvider {
  const nowS = nowSecond(now);
  const p = withLimitHit(db, withAuthProbe(baseProvider(db, slot.engine, now, slot.account), planCache(), slot.account), nowS, slot.account);
  return slot.account === DEFAULT_ACCOUNT_ID ? p : { ...p, account_id: slot.account, ...(slot.label ? { account_label: slot.label } : {}) };
}

/** Провайдеры сводки по текущему кэшу (без запуска команд): по строке на аккаунт. */
export function planProviders(db: DatabaseSync, now: Date = new Date()): PlanProvider[] {
  return slots().map((s) => providerFor(db, s, now));
}

function baseProvider(db: DatabaseSync, e: string, now: Date, account: string = DEFAULT_ACCOUNT_ID): PlanProvider {
  const nowS = nowSecond(now);
  if (e === "claude") return claudeProvider(db, planCache(), nowS, account);
  if (e === "codex") return codexProvider(planCache(), now, account);
  if (e === "antigravity") return agyProvider(planCache(), nowS);
  if (e === "qwen") return qwenProvider(planCache());
  return provider(e, [], { reason: NO_SOURCE[e] ?? "нет источника" });
}

/**
 * Окна подписки, которые ограничивают агента на модели `model`: общие окна («seven_day», «five_hour») — всегда,
 * окна одной модели («seven_day:fable») — только если id модели агента содержит её имя. Лимит Fable не
 * останавливает Opus и Sonnet: их держит только общий лимит, в который Fable тоже входит.
 */
export function windowsForModel(windows: PlanWindow[], model?: string): PlanWindow[] {
  const m = (model ?? "").toLowerCase();
  return windows.filter((w) => {
    const i = w.id.indexOf(":");
    // «gemini|gpt» — окно группы моделей: любая из подстрок
    return i < 0 || (m !== "" && w.id.slice(i + 1).split("|").some((k) => k !== "" && m.includes(k)));
  });
}

/**
 * Загрузка подписки для выбора агента на движке `engine` и модели `model`, 0..100; нет данных — undefined
 * (выбор работает как раньше). Кэш старше PLAN_PICK_STALE_MS — обновляется в фоне.
 */
export function planPctFor(db: DatabaseSync, engine: string, model?: string, now: Date = new Date(), account: string = DEFAULT_ACCOUNT_ID): number | undefined {
  if (!(PLAN_ENGINES as readonly string[]).includes(engine)) return undefined;
  ensurePlanUsage(PLAN_PICK_STALE_MS);
  // проценты разных аккаунтов не усредняются: только строка запрошенного
  const slot = slots().find((x) => x.engine === engine && x.account === account);
  if (!slot) return undefined;
  const p = providerFor(db, slot, now);
  const ws = windowsForModel(p.windows, model);
  return ws.length > 0 ? Math.max(...ws.map((w) => w.used_pct)) : undefined;
}

export function getPlanThreshold(db: DatabaseSync): number {
  const n = Number(getSetting(db, PLAN_THRESHOLD_KEY));
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : DEFAULT_PLAN_THRESHOLD_PCT;
}

export function setPlanThreshold(db: DatabaseSync, pct: number): void {
  setSetting(db, PLAN_THRESHOLD_KEY, String(pct));
}

/** Плитки: запуски агентов, их время и влитые задачи за `days` дней. */
export function planStats(db: DatabaseSync, now: Date = new Date(), days = PLAN_STATS_DAYS): PlanStats {
  const since = nowSecond(new Date(now.getTime() - days * 86_400_000));
  const runs = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(seconds), 0) AS s FROM runs WHERE started >= ?").get(since) as { n: number; s: number };
  const merged = db
    .prepare("SELECT COUNT(DISTINCT project_id || ':' || task_id) AS n FROM task_events WHERE kind = 'merged' AND time >= ?")
    .get(since) as { n: number };
  return { days, runs: Number(runs.n), seconds: Math.max(0, Math.round(Number(runs.s))), merged: Number(merged.n) };
}

/** Ответ GET /api/plan-usage. */
export function buildPlanUsage(db: DatabaseSync, now: Date = new Date()): PlanUsage {
  return PlanUsageSchema.parse({
    now: nowSecond(now),
    fetched_at: planCache() ? nowSecond(new Date(planCache()!.at)) : null,
    refreshing: planUsageRefreshing(),
    threshold_pct: getPlanThreshold(db),
    providers: planProviders(db, now),
    stats: planStats(db, now),
  });
}
