import type { DatabaseSync } from "node:sqlite";
import { ACCOUNT_ENGINES, DEFAULT_ACCOUNT_ID, pickAccount } from "@sheberhana/shared";
import type { AccountCandidate, EngineAccountRef, EngineLimitHit } from "@sheberhana/shared";
import { activeLimitHits } from "../db/quota.ts";
import { configuredAccounts, ensurePlanUsage } from "../quota/plan-cache.ts";
import { PLAN_PICK_STALE_MS, getPlanThreshold, planProviders, windowsForModel } from "../quota/plan-usage.ts";

// Выбор аккаунта движка до откладывания задачи: движок и модель те же, меняется только аккаунт. Выбор ничего не пишет
// (ни process.env, ни общий активный аккаунт): это ответ «какой аккаунт свободен сейчас», запуск перепроверит его сам.

/** Результат: свободный аккаунт или «недоступен весь движок» (прежняя причина ожидания — hit/процент). */
export type AccountSelection =
  | {
      kind: "picked";
      account_id: string;
      /** Самое загруженное окно выбранного аккаунта (окна модели учтены), 0..100; данных нет — undefined. */
      pct?: number;
    }
  | {
      kind: "all_unavailable";
      engine: string;
      /** Отказ с ближайшим сбросом среди аккаунтов с действующим отказом; процент без отказа — undefined. */
      hit?: EngineLimitHit;
      /** Наименьший процент среди аккаунтов — для строки журнала; данных нет — undefined. */
      pct?: number;
    };

export interface SelectOptions {
  /** Модель запуска: окна модели учитываются только для неё. */
  model?: string | undefined;
  /** Уже испробованные в этом обходе аккаунты (account_id) — пропускаются. */
  tried?: ReadonlySet<string>;
  /** Порог, %; нет — общий порог проекта (getPlanThreshold). */
  threshold?: number;
  now?: Date;
}

const hitAccount = (h: EngineLimitHit): string => h.account_id ?? DEFAULT_ACCOUNT_ID;

/** Порядок аккаунтов движка: default, затем включённые из конфигурации. Движок без аккаунтов — только default. */
export function accountRefs(engine: string): EngineAccountRef[] {
  const out: EngineAccountRef[] = [{ engine, account_id: DEFAULT_ACCOUNT_ID }];
  if (!(ACCOUNT_ENGINES as readonly string[]).includes(engine)) return out;
  for (const a of configuredAccounts()) if (a.engine === engine) out.push({ engine, account_id: a.account_id });
  return out;
}

/** Первый свободный аккаунт движка (default, затем конфиг) без действующего отказа и ниже порога. */
export function selectAccount(db: DatabaseSync, engine: string, o: SelectOptions = {}): AccountSelection {
  const now = o.now ?? new Date();
  const threshold = o.threshold ?? getPlanThreshold(db);
  ensurePlanUsage(PLAN_PICK_STALE_MS);
  const hits = activeLimitHits(db, now).filter((h) => h.engine === engine);
  const providers = planProviders(db, now).filter((p) => p.engine === engine);
  const refs = accountRefs(engine).filter((r) => !o.tried?.has(r.account_id));
  const pcts = new Map<string, number>();
  const candidates: AccountCandidate[] = refs.map((ref) => {
    const p = providers.find((x) => (x.account_id ?? DEFAULT_ACCOUNT_ID) === ref.account_id);
    // окна модели сводим к общим: pickAccount ищет модельное окно по равенству id, а у нас — по вхождению (windowsForModel)
    const ws = p ? windowsForModel(p.windows, o.model) : [];
    if (ws.length > 0) pcts.set(ref.account_id, Math.max(...ws.map((w) => w.used_pct)));
    return {
      ref,
      windows: ws.map((w) => ({ used_pct: w.used_pct })),
      hit: hits.some((h) => hitAccount(h) === ref.account_id),
    };
  });
  const r = pickAccount(engine, candidates, threshold, o.model);
  if (r.kind === "picked") {
    const pct = pcts.get(r.account.account_id);
    return { kind: "picked", account_id: r.account.account_id, ...(pct !== undefined ? { pct } : {}) };
  }
  const own = new Set(refs.map((x) => x.account_id));
  const mine = hits.filter((h) => own.has(hitAccount(h))).sort((a, b) => (a.until < b.until ? -1 : a.until > b.until ? 1 : 0));
  const all = [...pcts.values()];
  return {
    kind: "all_unavailable",
    engine,
    ...(mine[0] ? { hit: mine[0] } : {}),
    ...(all.length > 0 ? { pct: Math.min(...all) } : {}),
  };
}

/**
 * Действующий отказ движка целиком: нет свободного аккаунта и у недоступных есть отказ. Свободный аккаунт есть —
 * undefined (задачу не откладывают); все только выше порога без отказа — тоже undefined, как раньше.
 */
export function engineHit(db: DatabaseSync, engine: string, model?: string, now?: Date): EngineLimitHit | undefined {
  const s = selectAccount(db, engine, { model, ...(now ? { now } : {}) });
  return s.kind === "all_unavailable" ? s.hit : undefined;
}

/** Процент подписки для выбора агента: у выбранного аккаунта; свободного нет — наименьший по аккаунтам. */
export function enginePlanPct(db: DatabaseSync, engine: string, model?: string, now?: Date): number | undefined {
  const s = selectAccount(db, engine, { model, ...(now ? { now } : {}) });
  return s.pct;
}

/** Аккаунт для запуска: id выбранного, не-default; default и «нет свободного» — undefined (запуск идёт как раньше). */
export function runAccountId(db: DatabaseSync, engine: string, model?: string, tried?: ReadonlySet<string>): string | undefined {
  const s = selectAccount(db, engine, { model, ...(tried ? { tried } : {}) });
  return s.kind === "picked" && s.account_id !== DEFAULT_ACCOUNT_ID ? s.account_id : undefined;
}
