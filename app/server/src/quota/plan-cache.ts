import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import type { PlanWindow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { parseClaudeUsage } from "./plan-claude.ts";
import type { RunClaudeUsage } from "./plan-claude.ts";
import { parseAgyUsage } from "./plan-agy.ts";
import type { RunAgyUsage } from "./plan-agy.ts";
import { codexWindows, latestCodexLimits } from "./plan-codex.ts";
import { parseQwenModels } from "./plan-qwen.ts";
import type { QwenState, RunQwenModels } from "./plan-qwen.ts";
import type { CodexLimits } from "./plan-codex.ts";
import type { AuthEngine, EngineAuth } from "./plan-auth.ts";

/** Движки, у которых проверяется вход и наличие CLI. */
export const AUTH_ENGINES: readonly AuthEngine[] = ["claude", "codex", "qwen", "antigravity"];

/**
 * Кэш ответов провайдеров о лимитах подписки — без базы: им пользуются и сводка (plan-usage.ts), и запас движков
 * (db/quota.ts), где настоящий процент заменяет оценку по нашим запускам.
 */

/** Сколько живёт кэш: дольше — обновление в фоне при следующем запросе. */
export const PLAN_TTL_MS = 90_000;

export interface PlanUsageSources {
  /** Запуск `claude -p /usage`; нет — Claude только по потоку запусков. */
  claude?: RunClaudeUsage;
  /** Папки CODEX_HOME, где искать журналы сессий. */
  codexHomes?: string[];
  /** Запуск `agy -p /usage --output-format json`; нет — antigravity без данных. */
  agy?: RunAgyUsage;
  /** Запуск `qwen --list-models` — жив ли вход в подписку (процента qwen не отдаёт). */
  qwen?: RunQwenModels;
  /** Проверка «CLI установлен? вход выполнен?» одного движка (plan-auth.ts); нет — вход не проверяется. */
  auth?: (engine: AuthEngine) => Promise<EngineAuth>;
  /**
   * Аккаунты Claude/Codex, кроме default (его держат поля claude и codexHomes выше: прежние две папки Codex — только
   * в группе default). Функция, а не список: конфиг accounts.json читается при каждом обновлении и в сводке.
   */
  accounts?: () => PlanAccountSource[];
}

/** Источник лимитов одного аккаунта: свой запуск /usage (claude) или свои папки журналов (codex). */
export interface PlanAccountSource {
  engine: "claude" | "codex";
  account_id: string;
  /** Техническая подпись из конфига (без email и путей). */
  label: string;
  claude?: RunClaudeUsage;
  codexHomes?: string[];
}

/** Ответ источников одного аккаунта: у каждого своё время, своя ошибка. */
export interface AccountRaw {
  at: number;
  claude: { windows: PlanWindow[]; reason?: string; error?: string } | null;
  codex: { limits: CodexLimits | null; error?: string } | null;
}

export const accountKey = (engine: string, account: string): string => `${engine}\0${account}`;

export interface Raw {
  at: number;
  claude: { windows: PlanWindow[]; reason?: string; error?: string } | null;
  codex: { limits: CodexLimits | null; error?: string } | null;
  agy?: { windows: PlanWindow[]; reason?: string; error?: string } | null;
  qwen?: { state: QwenState | null; error?: string } | null;
  /** Проверка входа по движкам (аккаунт default); сбой проверки — signedIn null. */
  auth?: Partial<Record<AuthEngine, EngineAuth>>;
  /** Аккаунты кроме default по accountKey(engine, id). */
  accounts?: Record<string, AccountRaw>;
}

let sources: PlanUsageSources = {};
let cache: Raw | null = null;
let inFlight: Promise<Raw> | null = null;
const refreshListeners = new Set<(raw: Raw) => void>();

/** Подписка на каждое обновление кэша (применить проверку входа к базе); не сбрасывается configurePlanUsage. */
export function onPlanRefreshed(fn: (raw: Raw) => void): () => void {
  refreshListeners.add(fn);
  return () => refreshListeners.delete(fn);
}

/** Источники сервиса (main.ts) или подмена в тестах; сбрасывает кэш. Без вызова — ничего не запускается. */
export function configurePlanUsage(s: PlanUsageSources): void {
  sources = s;
  cache = null;
  inFlight = null;
}

export function planCache(): Raw | null {
  return cache;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Аккаунты из конфигурации источников; битый конфиг аккаунтов не роняет сводку default. */
export function configuredAccounts(): PlanAccountSource[] {
  if (!sources.accounts) return [];
  try {
    return sources.accounts().filter((a) => a.account_id !== DEFAULT_ACCOUNT_ID);
  } catch {
    return [];
  }
}

/** Ответ источников одного аккаунта; сбой не выходит за него. */
async function fetchAccount(a: PlanAccountSource): Promise<AccountRaw> {
  const claude: AccountRaw["claude"] =
    a.engine === "claude" && a.claude
      ? await a.claude().then(
          (text) => parseClaudeUsage(text),
          (e: unknown) => ({ windows: [] as PlanWindow[], error: errText(e) }),
        )
      : null;
  const codex: AccountRaw["codex"] =
    a.engine === "codex" && a.codexHomes && a.codexHomes.length > 0
      ? await latestCodexLimits(a.codexHomes).then(
          (limits) => ({ limits }),
          (e: unknown) => ({ limits: null, error: errText(e) }),
        )
      : null;
  return { at: Date.now(), claude, codex };
}

async function fetchAuth(): Promise<Raw["auth"]> {
  const probe = sources.auth;
  if (!probe) return undefined;
  const out: Partial<Record<AuthEngine, EngineAuth>> = {};
  await Promise.all(
    AUTH_ENGINES.map(async (e) => {
      out[e] = await probe(e).catch((): EngineAuth => ({ installed: true, signedIn: null, detail: "проверка входа не удалась" }));
    }),
  );
  return out;
}

async function fetchRaw(): Promise<Raw> {
  const accounts = configuredAccounts();
  const [claude, codex, agy, qwen, accountRaws, auth] = await Promise.all([
    sources.claude
      ? sources.claude().then(
          (text) => parseClaudeUsage(text),
          (e: unknown) => ({ windows: [] as PlanWindow[], error: errText(e) }),
        )
      : Promise.resolve(null),
    sources.codexHomes && sources.codexHomes.length > 0
      ? latestCodexLimits(sources.codexHomes).then(
          (limits) => ({ limits }),
          (e: unknown) => ({ limits: null, error: errText(e) }),
        )
      : Promise.resolve(null),
    sources.agy
      ? sources.agy().then(
          (text) => parseAgyUsage(text),
          (e: unknown) => ({ windows: [] as PlanWindow[], error: errText(e) }),
        )
      : Promise.resolve(null),
    sources.qwen
      ? sources.qwen().then(
          (text) => ({ state: parseQwenModels(text) }),
          (e: unknown) => ({ state: null, error: errText(e) }),
        )
      : Promise.resolve(null),
    Promise.all(accounts.map((a) => fetchAccount(a))),
    fetchAuth(),
  ]);
  const byAccount: Record<string, AccountRaw> = {};
  accounts.forEach((a, i) => {
    byAccount[accountKey(a.engine, a.account_id)] = accountRaws[i]!;
  });
  return { at: Date.now(), claude, codex, agy, qwen, accounts: byAccount, ...(auth ? { auth } : {}) };
}

/** Обновить сейчас (одно обновление на всех: второй вызов ждёт идущее). */
export function refreshPlanUsage(): Promise<void> {
  if (!inFlight) {
    const mine = fetchRaw();
    inFlight = mine;
    mine
      .then((r) => {
        if (inFlight !== mine) return;
        cache = r;
        for (const fn of [...refreshListeners]) {
          try {
            fn(r);
          } catch {
            // слушатель не должен ломать кэш
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (inFlight === mine) inFlight = null;
      });
  }
  return inFlight.then(() => undefined);
}

/** Кэш старше `maxAgeMs` (или его нет) — обновить в фоне; ошибки не выходят наружу. */
export function ensurePlanUsage(maxAgeMs: number = PLAN_TTL_MS): void {
  if (!sources.claude && !sources.auth && !sources.agy && !sources.qwen && !(sources.codexHomes && sources.codexHomes.length > 0) && configuredAccounts().length === 0) return;
  if (inFlight || (cache && Date.now() - cache.at < maxAgeMs)) return;
  refreshPlanUsage().catch(() => {});
}

export function planUsageRefreshing(): boolean {
  return inFlight !== null;
}

/**
 * Окно подписки движка по кэшу провайдера (команда или журнал, не поток): доля 0..1 и сброс. Только окна с известным
 * и ещё не прошедшим сбросом и без привязки к одной модели. Нет — null.
 */
export function cachedPlanWindow(
  engine: string,
  id: "five_hour" | "seven_day",
  now: Date = new Date(),
  account: string = DEFAULT_ACCOUNT_ID,
): { utilization: number; resets_at: string } | null {
  if (!cache) return null;
  const nowS = nowSecond(now);
  let windows: PlanWindow[] = [];
  if (account === DEFAULT_ACCOUNT_ID) {
    if (engine === "claude") windows = cache.claude?.windows ?? [];
    else if (engine === "codex" && cache.codex?.limits) windows = codexWindows(cache.codex.limits, now);
  } else {
    const a = cache.accounts?.[accountKey(engine, account)];
    if (engine === "claude") windows = a?.claude?.windows ?? [];
    else if (engine === "codex" && a?.codex?.limits) windows = codexWindows(a.codex.limits, now);
  }
  const w = windows.find((x) => x.id === id && !x.model && x.resets_at !== null && x.resets_at > nowS);
  return w ? { utilization: w.used_pct / 100, resets_at: w.resets_at! } : null;
}
