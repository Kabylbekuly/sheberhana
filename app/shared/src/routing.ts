import { z } from "zod";
import { ComplexitySchema, type Complexity } from "./task.ts";
import { ExamSummaryRowSchema } from "./exam.ts";

const Count = z.number().int().min(0);
const EscalateAfter = z.number().int().min(1).max(10);

export const COMPLEXITY_ORDER: Complexity[] = ["easy", "normal", "hard"];

export const COMPLEXITY_LABEL: Record<Complexity, string> = {
  easy: "лёгкая",
  normal: "обычная",
  hard: "сложная",
};

/** Откуда взята модель запуска. */
export const ModelSourceSchema = z.enum(["agent", "task", "project_rule", "global_rule", "engine_default"]);
export type ModelSource = z.infer<typeof ModelSourceSchema>;

/** Порядок выбора модели: первый найденный источник побеждает. */
export const MODEL_PRECEDENCE: ModelSource[] = ["agent", "task", "project_rule", "global_rule", "engine_default"];

export const MODEL_SOURCE_LABEL: Record<ModelSource, string> = {
  agent: "модель агента",
  task: "модель задачи",
  project_rule: "правило проекта",
  global_rule: "общее правило",
  engine_default: "модель движка по умолчанию",
};

export const RoutingRuleSchema = z.object({
  engine: z.string().trim().min(1),
  model: z.string().trim().min(1),
});
export type RoutingRule = z.infer<typeof RoutingRuleSchema>;

/** Правило на каждый уровень сложности; null — правила нет. */
export const RoutingRulesSchema = z.object({
  easy: RoutingRuleSchema.nullable(),
  normal: RoutingRuleSchema.nullable(),
  hard: RoutingRuleSchema.nullable(),
});
export type RoutingRules = z.infer<typeof RoutingRulesSchema>;

/**
 * Правила по виду работы: область задачи (`area`, ключ приводится к верхнему регистру) → движок и модель.
 * Сильнее правил сложности. Нет поля или пустая таблица — выбор только по сложности.
 */
export const ByAreaSchema = z.record(z.string().trim().min(1).transform((s) => s.toUpperCase()), RoutingRuleSchema);
export type ByArea = z.infer<typeof ByAreaSchema>;

/** Общие правила сервиса. */
export const RoutingSettingsSchema = z.object({
  rules: RoutingRulesSchema,
  escalate_after: EscalateAfter,
  by_area: ByAreaSchema.optional(),
});
export type RoutingSettings = z.infer<typeof RoutingSettingsSchema>;

export const DEFAULT_ROUTING: RoutingSettings = {
  rules: {
    easy: { engine: "claude", model: "claude-haiku-5-5" },
    normal: { engine: "claude", model: "claude-sonnet-5-5" },
    hard: { engine: "claude", model: "claude-opus-5-5" },
  },
  escalate_after: 2,
};

/** Переопределение проекта; null — берётся общее. */
export const ProjectRoutingSchema = z.object({
  rules: RoutingRulesSchema,
  escalate_after: EscalateAfter.nullable(),
  by_area: ByAreaSchema.optional(),
});
export type ProjectRouting = z.infer<typeof ProjectRoutingSchema>;

export const EMPTY_PROJECT_ROUTING: ProjectRouting = {
  rules: { easy: null, normal: null, hard: null },
  escalate_after: null,
};

export const RuleFromSchema = z.enum(["project", "global", "none"]);
export type RuleFrom = z.infer<typeof RuleFromSchema>;

const EffectiveRuleSchema = z.object({
  rule: RoutingRuleSchema.nullable(),
  from: RuleFromSchema,
});

export const EffectiveRoutingSchema = z.object({
  rules: z.object({
    easy: EffectiveRuleSchema,
    normal: EffectiveRuleSchema,
    hard: EffectiveRuleSchema,
  }),
  escalate_after: z.number().int(),
  escalate_from: z.enum(["project", "global"]),
  /** Правила областей: проект поверх общих по ключу; нет таблиц — поля нет. */
  by_area: z.record(z.string(), z.object({ rule: RoutingRuleSchema, from: z.enum(["project", "global"]) })).optional(),
});
export type EffectiveRouting = z.infer<typeof EffectiveRoutingSchema>;

export const ProjectRoutingViewSchema = z.object({
  project_id: z.number().int(),
  override: ProjectRoutingSchema,
  effective: EffectiveRoutingSchema,
});
export type ProjectRoutingView = z.infer<typeof ProjectRoutingViewSchema>;

export const ComplexityEstimateRequestSchema = z.object({
  title: z.string(),
  body: z.string().optional(),
  scope: z.array(z.string()).optional(),
  depends_on: z.array(z.string()).optional(),
});
export type ComplexityEstimateRequest = z.infer<typeof ComplexityEstimateRequestSchema>;

export const ComplexityEstimateSchema = z.object({
  level: ComplexitySchema,
  reason: z.string(),
  /** Кто оценил: модель Jev; нет поля — формула по признакам (routing/estimate.ts). */
  source: z.enum(["jev"]).optional(),
});
export type ComplexityEstimate = z.infer<typeof ComplexityEstimateSchema>;

export const ComplexityUsageRowSchema = z.object({
  level: ComplexitySchema,
  tasks: Count,
  closed_tasks: Count,
  first_try_tasks: Count,
  first_try_share: z.number().min(0).max(1).nullable(),
  escalated_tasks: Count,
  runs: Count,
  tokens: Count,
  cost_usd: z.number().min(0),
});
export type ComplexityUsageRow = z.infer<typeof ComplexityUsageRowSchema>;

export const ComplexityUsageSchema = z.object({
  rows: z.array(ComplexityUsageRowSchema),
  strong: z.object({
    engine: z.string().nullable(),
    model: z.string().nullable(),
    actual_cost_usd: z.number().min(0),
    /** null — честно не посчитать, причина в note. */
    cost_usd: z.number().min(0).nullable(),
    note: z.string(),
  }),
  /** Сводка экзаменов моделей рядом с реальными запусками; нет экзаменов — поля нет. */
  exams: z.array(ExamSummaryRowSchema).optional(),
});
export type ComplexityUsage = z.infer<typeof ComplexityUsageSchema>;
