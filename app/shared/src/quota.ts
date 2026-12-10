import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { AccountIdSchema } from "./engine-account.ts";

/** Движки, плитки которых показываются всегда. */
export const QUOTA_ENGINES = ["claude", "codex", "antigravity"] as const;

/** Доля лимита, с которой запас считается «на исходе». */
export const QUOTA_WARN_SHARE = 0.8;

export const EngineNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);

/** Начало недели лимита: 1 — понедельник, время «HH:MM». */
export const WeekStartSchema = z.object({
  weekday: z.number().int().min(1).max(7),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
});
export type WeekStart = z.infer<typeof WeekStartSchema>;

/** Лимиты движка; null — лимит не задан. */
export const EngineLimitSchema = z.object({
  window_hours: z.number().int().min(1).max(168),
  window_tokens: z.number().int().positive().nullable(),
  window_usd: z.number().positive().nullable(),
  week_tokens: z.number().int().positive().nullable(),
  week_usd: z.number().positive().nullable(),
  week_start: WeekStartSchema,
});
export type EngineLimit = z.infer<typeof EngineLimitSchema>;

export const DEFAULT_ENGINE_LIMIT: EngineLimit = {
  window_hours: 5,
  window_tokens: null,
  window_usd: null,
  week_tokens: null,
  week_usd: null,
  week_start: { weekday: 1, time: "00:00" },
};

export const EngineLimitsSchema = z.object({
  engines: z.record(EngineNameSchema, EngineLimitSchema),
});
export type EngineLimits = z.infer<typeof EngineLimitsSchema>;

export const EMPTY_ENGINE_LIMITS: EngineLimits = { engines: {} };

/** Отказ движка по лимиту. until_known=false — время сброса не распознано, взято окно. */
export const EngineLimitHitSchema = z.object({
  engine: EngineNameSchema,
  /** Аккаунт движка; нет поля — default. */
  account_id: AccountIdSchema.optional(),
  text: z.string().max(500),
  time: DateTimeSecSchema,
  until: DateTimeSecSchema,
  until_known: z.boolean(),
  project_id: z.number().int(),
  task_id: z.string().nullable(),
  run_id: z.number().int().nullable(),
  agent: z.string(),
  /** auth — запуск отказал, потому что слетел вход в подписку; нет поля — отказ по лимиту. */
  kind: z.enum(["limit", "auth"]).optional(),
});
export type EngineLimitHit = z.infer<typeof EngineLimitHitSchema>;

/** none — лимит не задан; warn — доля ≥ 0.8; over — ≥ 1 или активный отказ. */
export const QuotaLevelSchema = z.enum(["none", "ok", "warn", "over"]);
export type QuotaLevel = z.infer<typeof QuotaLevelSchema>;

export const QuotaPeriodSchema = z.object({
  since: DateTimeSecSchema.nullable(),
  resets_at: DateTimeSecSchema.nullable(),
  spent_tokens: z.number().int().min(0),
  spent_usd: z.number().min(0),
  limit_tokens: z.number().int().nullable(),
  limit_usd: z.number().nullable(),
  left_tokens: z.number().int().min(0).nullable(),
  left_usd: z.number().min(0).nullable(),
  share: z.number().min(0).nullable(),
  level: QuotaLevelSchema,
  /** Процент использования окна (0..100): из снимка лимита движка или оценка по настройкам. */
  used_pct: z.number().min(0).nullable().optional(),
  /** Остаток в процентах окна (0..100). */
  left_pct: z.number().min(0).nullable().optional(),
  /** engine — снимок лимита из потока движка; estimate — доля по настроенному лимиту. */
  source: z.enum(["engine", "estimate"]).nullable().optional(),
});
export type QuotaPeriod = z.infer<typeof QuotaPeriodSchema>;

export const EngineQuotaSchema = z.object({
  engine: EngineNameSchema,
  configured: z.boolean(),
  window_hours: z.number().int(),
  window: QuotaPeriodSchema,
  week: QuotaPeriodSchema,
  level: QuotaLevelSchema,
  hit: EngineLimitHitSchema.nullable(),
});
export type EngineQuota = z.infer<typeof EngineQuotaSchema>;

export const QuotaSchema = z.object({
  now: DateTimeSecSchema,
  engines: z.array(EngineQuotaSchema),
});
export type Quota = z.infer<typeof QuotaSchema>;

const LEVEL_RANK: Record<QuotaLevel, number> = { none: 0, ok: 1, warn: 2, over: 3 };

export function quotaLevel(share: number | null): QuotaLevel {
  if (share === null) return "none";
  if (share < QUOTA_WARN_SHARE) return "ok";
  if (share < 1) return "warn";
  return "over";
}

export function worstLevel(...levels: QuotaLevel[]): QuotaLevel {
  let worst: QuotaLevel = "none";
  for (const l of levels) if (LEVEL_RANK[l] > LEVEL_RANK[worst]) worst = l;
  return worst;
}
