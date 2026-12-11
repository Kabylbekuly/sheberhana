import { z } from "zod";
import { EngineNameSchema } from "./quota.ts";
import { DateTimeSecSchema } from "./run.ts";

export const FALLBACK_LINKS_MAX = 8;
export const FALLBACK_MODEL_MAX = 100;
export const FALLBACK_RETRIES_MIN = 1;
export const FALLBACK_RETRIES_MAX = 3;
export const RELIABILITY_KEY_MAX = 140;
export const RELIABILITY_OVERRIDES_MAX = 50;

/** Ключ пары движок+модель для настроек надёжности: `"engine/model"` (пустая модель → `"engine/"`). */
export function reliabilityKey(engine: string, model?: string | null): string {
  return `${engine.trim()}/${model?.trim() ?? ""}`;
}

/** Одно звено запасной цепочки: движок и необязательная модель. */
export const FallbackLinkSchema = z.object({
  engine: EngineNameSchema,
  model: z.string().trim().min(1).max(FALLBACK_MODEL_MAX).optional(),
});
export type FallbackLink = z.infer<typeof FallbackLinkSchema>;

const FallbackLinksSchema = z
  .array(FallbackLinkSchema)
  .max(FALLBACK_LINKS_MAX)
  .refine(
    (links) => new Set(links.map((l) => reliabilityKey(l.engine, l.model))).size === links.length,
    { message: "звенья цепочки не должны повторяться (пара движок+модель)" },
  );

const FallbackRetriesSchema = z.number().int().min(FALLBACK_RETRIES_MIN).max(FALLBACK_RETRIES_MAX);

/** Запасная цепочка движков: links (0..8 без повторов пары engine+model), retries (1..3 запуска на звено). */
export const FallbackChainSchema = z.object({
  links: FallbackLinksSchema,
  retries: FallbackRetriesSchema,
});
export type FallbackChain = z.infer<typeof FallbackChainSchema>;

/** Пустые звенья — порядок по умолчанию (SPR-52-SERVER-FALLBACK_ON_FAILURE). */
export const DEFAULT_FALLBACK: FallbackChain = { links: [], retries: 1 };

/** Переопределение запасной цепочки для проекта; null — наследовать общую настройку. */
export const ProjectFallbackSchema = z.object({
  links: FallbackLinksSchema.nullable(),
  retries: FallbackRetriesSchema.nullable(),
});
export type ProjectFallback = z.infer<typeof ProjectFallbackSchema>;

export const EMPTY_PROJECT_FALLBACK: ProjectFallback = { links: null, retries: null };

export const FallbackSourceSchema = z.enum(["project", "global"]);
export type FallbackSource = z.infer<typeof FallbackSourceSchema>;

/** Ответ API для проекта: свои настройки, общие, итоговая цепочка и её источник. */
export const FallbackViewSchema = z.object({
  project: ProjectFallbackSchema,
  global: FallbackChainSchema,
  effective: FallbackChainSchema,
  from: FallbackSourceSchema,
});
export type FallbackView = z.infer<typeof FallbackViewSchema>;

export const ReliabilityOverrideSchema = z.enum(["reliable", "unreliable"]);
export type ReliabilityOverride = z.infer<typeof ReliabilityOverrideSchema>;

/** Ключ переопределения надёжности вида `"engine/model"` (или `"engine/"` для модели по умолчанию), ≤ 140 символов. */
export const ReliabilityKeySchema = z
  .string()
  .min(2)
  .max(RELIABILITY_KEY_MAX)
  .regex(/^[a-z][a-z0-9_-]{0,31}\/.*$/);

/** Пробная задача для сбойной пары раз в сутки (часы между пробами). */
export const FAIL_RULE_PROBE_HOURS = 24;

/** Правило «сбойная пара не получает задачи кода и планы»: выключатель, окно в днях, минимум запусков, порог. */
export const FailRuleSettingsSchema = z.object({
  enabled: z.boolean(),
  days: z.number().int().min(1).max(30),
  min_runs: z.number().int().min(1).max(500),
  max_failure_share: z.number().min(0).max(1),
});
export type FailRuleSettings = z.infer<typeof FailRuleSettingsSchema>;

export const DEFAULT_FAIL_RULE: FailRuleSettings = {
  enabled: true,
  days: 7,
  min_runs: 20,
  max_failure_share: 0.2,
};

/** Настройки оценки надёжности движков и ручные переопределения (ключ `engine_reliability` в `settings`). */
export const ReliabilitySettingsSchema = z.object({
  window: z.number().int().min(5).max(100).default(20),
  min_runs: z.number().int().min(1).max(50).default(5),
  max_failure_share: z.number().min(0).max(1).default(0.25),
  overrides: z
    .record(ReliabilityKeySchema, ReliabilityOverrideSchema)
    .refine((o) => Object.keys(o).length <= RELIABILITY_OVERRIDES_MAX, {
      message: `не более ${RELIABILITY_OVERRIDES_MAX} ключей в overrides`,
    })
    .default(() => ({})),
  /** Необязательно: без поля действует DEFAULT_FAIL_RULE (см. failRuleOf). */
  fail_rule: FailRuleSettingsSchema.optional(),
});
export type ReliabilitySettings = z.infer<typeof ReliabilitySettingsSchema>;
export type ReliabilitySettingsInput = z.input<typeof ReliabilitySettingsSchema>;

export const DEFAULT_RELIABILITY_SETTINGS: ReliabilitySettings = {
  window: 20,
  min_runs: 5,
  max_failure_share: 0.25,
  overrides: {},
};

/** Правило сбоев из настроек надёжности: сохранённое или DEFAULT_FAIL_RULE. */
export function failRuleOf(settings: ReliabilitySettings): FailRuleSettings {
  return settings.fail_rule ?? { ...DEFAULT_FAIL_RULE };
}

export const FAILURE_KINDS = ["start", "quit", "stuck", "max_turns", "network"] as const;
export const FailureKindSchema = z.enum(FAILURE_KINDS);
export type FailureKind = z.infer<typeof FailureKindSchema>;

export const ReliabilitySourceSchema = z.enum(["auto", "override", "too_few"]);
export type ReliabilitySource = z.infer<typeof ReliabilitySourceSchema>;

export const LastFailureSchema = z.object({
  time: DateTimeSecSchema,
  kind: FailureKindSchema,
  task_id: z.string().min(1).optional(),
  text: z.string().max(500),
});
export type LastFailure = z.infer<typeof LastFailureSchema>;

const Count = z.number().int().min(0);

/** Состояние правила сбоев для пары движок+модель за окно правила. */
export const FailRuleStatSchema = z.object({
  days: z.number().int(),
  runs: Count,
  failures: Count,
  share: z.number().min(0).max(1),
  off: z.boolean(),
  probe_due: z.boolean(),
});
export type FailRuleStat = z.infer<typeof FailRuleStatSchema>;

/** Сводка надёжности пары движок+модель. */
export const EngineReliabilitySchema = z.object({
  engine: EngineNameSchema,
  model: z.string().max(FALLBACK_MODEL_MAX),
  runs: Count,
  failures: Count,
  share: z.number().min(0).max(1),
  streak: Count,
  kinds: z.partialRecord(FailureKindSchema, Count),
  unreliable: z.boolean(),
  source: ReliabilitySourceSchema,
  last_failure: LastFailureSchema.optional(),
  rule: FailRuleStatSchema.optional(),
});
export type EngineReliability = z.infer<typeof EngineReliabilitySchema>;
