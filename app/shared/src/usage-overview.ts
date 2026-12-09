import { z } from "zod";
import { DaySchema, UsageLimitSchema, UsagePeriodEnum, UsageSummarySchema } from "./run.ts";

const Count = z.number().int().min(0);

/** День ряда сводки расхода. */
export const UsageDaySchema = z.object({
  day: DaySchema,
  runs: Count,
  tokens: Count,
  cost_usd: z.number().min(0),
});
export type UsageDay = z.infer<typeof UsageDaySchema>;

/**
 * Сводка «Расхода» одним ответом: `GET /api/usage/overview?project=&agent=&period=`.
 * Параметры как у `/api/usage`, без `by`; `period` по умолчанию `week`.
 * `days` — по возрастанию дня; `reconcile_available` — есть ли ccusage для сверки.
 */
export const UsageOverviewSchema = z.object({
  period: UsagePeriodEnum,
  total: UsageSummarySchema.shape.total,
  failed: Count,
  limits: z.array(UsageLimitSchema),
  days: z.array(UsageDaySchema),
  reconcile_available: z.boolean(),
});
export type UsageOverview = z.infer<typeof UsageOverviewSchema>;
