import { z } from "zod";

/**
 * Аккаунт движка (Claude/Codex): единый идентификатор для запуска, состояния и лимитов.
 * В публичных типах нет токенов, email и путей: состояние аккаунта сервер держит в своей папке по id.
 */

/** Аккаунт существующего входа; всегда неявно первый, в конфигурации не хранится. */
export const DEFAULT_ACCOUNT_ID = "default";

/** Движки, у которых бывают дополнительные аккаунты. */
export const ACCOUNT_ENGINES = ["claude", "codex"] as const;

/** Безопасный ASCII: строчная латиница, цифры, «-» и «_»; начало с буквы или цифры; без точек и слэшей. */
export const AccountIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
export type AccountId = z.infer<typeof AccountIdSchema>;

/** Подпись для людей: без управляющих символов и переводов строк. */
export const AccountLabelSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);

export const AccountEngineSchema = z.enum(ACCOUNT_ENGINES);
export type AccountEngine = z.infer<typeof AccountEngineSchema>;

/** Ссылка на аккаунт: engine + account_id. */
export const EngineAccountRefSchema = z.object({
  engine: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  account_id: AccountIdSchema,
});
export type EngineAccountRef = z.infer<typeof EngineAccountRefSchema>;

/** Один дополнительный аккаунт в конфигурации. Без токенов и путей. */
export const EngineAccountConfigSchema = z
  .object({
    engine: AccountEngineSchema,
    id: AccountIdSchema.refine((v) => v !== DEFAULT_ACCOUNT_ID, "default зарезервирован"),
    label: AccountLabelSchema,
    enabled: z.boolean(),
  })
  .strict();
export type EngineAccountConfig = z.infer<typeof EngineAccountConfigSchema>;

/** Порядок массива — порядок выбора после неявного default; пара (engine, id) уникальна. */
export const EngineAccountsConfigSchema = z
  .array(EngineAccountConfigSchema)
  .max(32)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((a, i) => {
      const key = `${a.engine}/${a.id}`;
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [i, "id"], message: `дубль аккаунта ${key}` });
      seen.add(key);
    });
  });
export type EngineAccountsConfig = z.infer<typeof EngineAccountsConfigSchema>;

/** Отсутствие account_id означает default. */
export function accountIdOf(ref: { account_id?: string | undefined } | null | undefined): string {
  return ref?.account_id ?? DEFAULT_ACCOUNT_ID;
}

/** Порядок выбора движка: default первым, затем включённые из конфигурации в порядке массива. */
export function accountOrder(engine: string, config: readonly EngineAccountConfig[]): EngineAccountRef[] {
  const out: EngineAccountRef[] = [{ engine, account_id: DEFAULT_ACCOUNT_ID }];
  for (const a of config) if (a.engine === engine && a.enabled) out.push({ engine, account_id: a.id });
  return out;
}

/**
 * Что известно о лимитах аккаунта для выбора. Окна — как в PlanWindow: у модельного окна задан model.
 * used_pct = null — процент неизвестен: сам по себе лимитом не считается.
 */
export interface AccountLimitWindow {
  model?: string | undefined;
  used_pct: number | null;
}
export interface AccountCandidate {
  ref: EngineAccountRef;
  windows: readonly AccountLimitWindow[];
  /** Активный отказ движка по лимиту (EngineLimitHit) для этого аккаунта. */
  hit?: boolean | undefined;
}

/**
 * Результат выбора аккаунта. all_unavailable — отдельный результат: движок не меняется,
 * вызывающий ждёт или откладывает запуск. unavailable перечисляет причину по каждому аккаунту.
 */
export type AccountPick =
  | { kind: "picked"; account: EngineAccountRef }
  | { kind: "all_unavailable"; engine: string; unavailable: { account: EngineAccountRef; reason: "hit" | "over_threshold" }[] };

/**
 * Контракт выбора: берётся первый по порядку аккаунт, не упёршийся в лимит.
 * Порог прежний (threshold_pct): used_pct ≥ порога — недоступен. Окна без модели считаются всегда,
 * модельные — только если задана model запуска и она совпадает. Неизвестный процент (null) лимитом не считается;
 * активный отказ (hit) — считается. Все недоступны — all_unavailable.
 */
export function pickAccount(
  engine: string,
  candidates: readonly AccountCandidate[],
  thresholdPct: number,
  model?: string,
): AccountPick {
  const unavailable: { account: EngineAccountRef; reason: "hit" | "over_threshold" }[] = [];
  for (const c of candidates) {
    if (c.ref.engine !== engine) continue;
    if (c.hit) {
      unavailable.push({ account: c.ref, reason: "hit" });
      continue;
    }
    const over = c.windows.some(
      (w) => w.used_pct !== null && w.used_pct >= thresholdPct && (w.model === undefined || w.model === model),
    );
    if (over) unavailable.push({ account: c.ref, reason: "over_threshold" });
    else return { kind: "picked", account: c.ref };
  }
  return { kind: "all_unavailable", engine, unavailable };
}
