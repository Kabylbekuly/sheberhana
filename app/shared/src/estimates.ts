import { z } from "zod";
import { ComplexitySchema, TaskIdSchema } from "./task.ts";

const Count = z.number().int().min(0);

/** Строка точности: группа задач (всё / область / область + сложность). */
export const EstimateGroupSchema = z.object({
  /** Закрытых задач с оценкой в группе. */
  count: Count,
  /** Медиана отношения факт/оценка: больше 1 — lead занижает. */
  median_ratio: z.number(),
  /** Доля задач, у которых факт в пределах ±30% от оценки (0..1). */
  within_30: z.number(),
  /** Медиана оценки и медиана факта, минут. */
  median_estimate_min: z.number(),
  median_actual_min: z.number(),
});
export type EstimateGroup = z.infer<typeof EstimateGroupSchema>;

export const EstimateBreakdownRowSchema = EstimateGroupSchema.extend({
  area: z.string(),
  complexity: ComplexitySchema,
});
export type EstimateBreakdownRow = z.infer<typeof EstimateBreakdownRowSchema>;

export const EstimateMissSchema = z.object({
  task_id: TaskIdSchema,
  area: z.string(),
  complexity: ComplexitySchema,
  estimate_min: z.number().int(),
  actual_min: z.number().int(),
  ratio: z.number(),
});
export type EstimateMiss = z.infer<typeof EstimateMissSchema>;

/** Точность оценок lead по последним закрытым задачам проекта. */
export const EstimatesReportSchema = z.object({
  /** Сколько последних закрытых задач с оценкой учтено (до 50). */
  count: Count,
  /** null — задач с оценкой нет. */
  overall: EstimateGroupSchema.nullable(),
  by_area: z.array(EstimateGroupSchema.extend({ area: z.string() })),
  by_complexity: z.array(EstimateGroupSchema.extend({ complexity: ComplexitySchema })),
  by_area_complexity: z.array(EstimateBreakdownRowSchema),
  /** До 5 худших промахов (дальше всего от 1 по отношению факт/оценка). */
  worst: z.array(EstimateMissSchema),
});
export type EstimatesReport = z.infer<typeof EstimatesReportSchema>;
