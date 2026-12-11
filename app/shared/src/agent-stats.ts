import { z } from "zod";
import { AgentStateSchema } from "./agent-state.ts";
import { DateTimeSecSchema } from "./run.ts";
import { UsagePeriodEnum } from "./run.ts";

/** Переход состояния агента внутри запуска (запись для сводки). */
export const AgentStateTransitionSchema = z.object({
  run_id: z.number().int().positive(),
  state: AgentStateSchema,
  at: DateTimeSecSchema,
});
export type AgentStateTransition = z.infer<typeof AgentStateTransitionSchema>;

/** Строка сводки по агенту или движку: секунды работы, ожидания (permission+question), простоя (finished до конца запуска). */
export const AgentStatsRowSchema = z.object({
  key: z.string().min(1),
  work_s: z.number().int().nonnegative(),
  wait_s: z.number().int().nonnegative(),
  idle_s: z.number().int().nonnegative(),
  runs: z.number().int().nonnegative(),
});
export type AgentStatsRow = z.infer<typeof AgentStatsRowSchema>;

/** Строка по области: задачи, возвраты и средняя цена. */
export const AgentAreaCostRowSchema = z.object({
  area: z.string().min(1),
  tasks: z.number().int().nonnegative(),
  done_tasks: z.number().int().nonnegative(),
  no_return_tasks: z.number().int().nonnegative(),
  no_return_share: z.number().min(0).max(1).nullable(),
  avg_cost_usd: z.number().nonnegative().nullable(),
});
export type AgentAreaCostRow = z.infer<typeof AgentAreaCostRowSchema>;

export const AgentStatsSchema = z.object({
  period: UsagePeriodEnum,
  by_agent: z.array(AgentStatsRowSchema),
  by_engine: z.array(AgentStatsRowSchema),
  by_area: z.array(AgentAreaCostRowSchema),
});
export type AgentStats = z.infer<typeof AgentStatsSchema>;
