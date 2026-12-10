import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";
import { AccountIdSchema, AccountLabelSchema } from "./engine-account.ts";

/**
 * Лимиты подписок провайдеров — как их сообщает сам провайдер (а не оценка по нашим запускам, как в quota.ts):
 * Claude — вывод `claude -p /usage`, Codex — `rate_limits` из журналов сессий, Antigravity — `agy -p /usage`. qwen лимит не сообщает.
 */

/** Движки, чьи подписки показываются в сводке, — в этом порядке. */
export const PLAN_ENGINES = ["claude", "codex", "qwen", "antigravity"] as const;

/** Порог по умолчанию: агенту с лимитом подписки от него и выше новая задача не отдаётся. */
export const DEFAULT_PLAN_THRESHOLD_PCT = 90;

/** Откуда процент: cli — команда движка; session_log — журнал сессий движка; stream — событие лимита из потока нашего запуска. */
export const PlanSourceSchema = z.enum(["cli", "session_log", "stream"]);
export type PlanSource = z.infer<typeof PlanSourceSchema>;

export const PlanWindowSchema = z.object({
  /** five_hour, seven_day, seven_day:<модель> … */
  id: z.string(),
  /** Длина окна в минутах; неизвестна — null. */
  minutes: z.number().int().positive().nullable(),
  /** Модель, если окно только для неё (недельный лимит Fable и т. п.). */
  model: z.string().optional(),
  used_pct: z.number().min(0),
  /** Время сброса (местное); не разобрать — null. */
  resets_at: DateTimeSecSchema.nullable(),
  source: PlanSourceSchema,
});
export type PlanWindow = z.infer<typeof PlanWindowSchema>;

export const PlanProviderSchema = z.object({
  engine: z.string(),
  /** Аккаунт движка: одна строка providers на аккаунт; нет поля — default. */
  account_id: AccountIdSchema.optional(),
  account_label: AccountLabelSchema.optional(),
  /** ok — есть хотя бы одно окно; none — источника нет; error — источник есть, но прочитать не вышло. */
  status: z.enum(["ok", "none", "error"]),
  windows: z.array(PlanWindowSchema),
  /** Самый загруженный из ещё не сброшенных окон, 0..100; нет окон — null. */
  max_pct: z.number().min(0).nullable(),
  /** Когда провайдер сообщил эти цифры (для журналов — время записи); нет — null. */
  as_of: DateTimeSecSchema.nullable(),
  /** Почему нет данных или чего не хватает — по-русски, для владельца. */
  reason: z.string().optional(),
  /** Тариф, если провайдер его называет (plus, pro…). */
  plan: z.string().optional(),
});
export type PlanProvider = z.infer<typeof PlanProviderSchema>;

/** Плитки страницы «Расход»: запуски агентов, их время и влитые задачи за `days` дней. */
export const PlanStatsSchema = z.object({
  days: z.number().int().positive(),
  runs: z.number().int().min(0),
  seconds: z.number().int().min(0),
  merged: z.number().int().min(0),
});
export type PlanStats = z.infer<typeof PlanStatsSchema>;

export const PlanUsageSchema = z.object({
  now: DateTimeSecSchema,
  /** Когда сводка собрана; ещё ни разу — null. */
  fetched_at: DateTimeSecSchema.nullable(),
  /** Идёт обновление в фоне: цифры могут смениться через несколько секунд. */
  refreshing: z.boolean(),
  threshold_pct: z.number().int().min(1).max(100),
  providers: z.array(PlanProviderSchema),
  stats: PlanStatsSchema,
});
export type PlanUsage = z.infer<typeof PlanUsageSchema>;

export const PlanUsageSettingsSchema = z.object({ threshold_pct: z.number().int().min(1).max(100) });
export type PlanUsageSettings = z.infer<typeof PlanUsageSettingsSchema>;
