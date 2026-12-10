import { z } from "zod";
import { AgentRoleSchema } from "./agent.ts";
import { ComplexitySchema, TaskSchema, TaskDetailSchema } from "./task.ts";
import { ModelSourceSchema } from "./routing.ts";
import { AccountIdSchema } from "./engine-account.ts";

export const DateTimeSecSchema = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
const Count = z.number().int().min(0);

export const RunStepSchema = z.object({
  kind: z.enum(["read", "edit", "run", "think", "ask", "other"]),
  text: z.string().min(1).max(80),
  at: DateTimeSecSchema,
});
export type RunStep = z.infer<typeof RunStepSchema>;

/** GET task lists/detail: live metadata is optional and is never stored with the task. */
export const TaskWithRunStepSchema = TaskSchema.extend({ last_step: RunStepSchema.optional() });
export const TaskDetailWithRunStepSchema = TaskDetailSchema.extend({ last_step: RunStepSchema.optional() });
export type TaskWithRunStep = z.infer<typeof TaskWithRunStepSchema>;
export type TaskDetailWithRunStep = z.infer<typeof TaskDetailWithRunStepSchema>;

export const RunSchema = z.object({
  last_step: RunStepSchema.optional(),
  id: z.number().int(),
  project_id: z.number().int(),
  task_id: z.string().nullable(),
  agent: z.string(),
  agent_id: z.number().int().optional(),
  role: AgentRoleSchema,
  engine: z.string(),
  /** Аккаунт движка; нет поля — default. */
  account_id: AccountIdSchema.optional(),
  model: z.string().optional(),
  started: DateTimeSecSchema,
  finished: DateTimeSecSchema.optional(),
  status: z.string(),
  exit_code: z.number().int().nullable(),
  seconds: Count,
  /** Уровень, по правилу которого выбрана модель (уже после повышения). */
  complexity: ComplexitySchema.optional(),
  model_source: ModelSourceSchema.optional(),
  /** Например «правило проекта: сложная → claude-opus-5-5». */
  model_reason: z.string().optional(),
  /** Процент недельного лимита подписки, который пришёлся на запуск; null — не посчитать. */
  week_pct: z.number().min(0).nullable().optional(),
  /** Процент посчитан по оценке (нет снимка лимита движка за эту неделю). */
  estimate: z.boolean().optional(),
  /** Идентификатор сессии CLI движка (claude `session_id`, codex `thread_id`); по нему продолжают сессию после ответа владельца. */
  engine_session_id: z.string().optional(),
});
export type Run=z.infer<typeof RunSchema>;

export const UsageFieldsSchema = z.object({
  status: z.string(),
  turns: Count,
  input: Count,
  output: Count,
  cache_read: Count,
  cache_write: Count,
  cost_usd: z.number().min(0),
  model: z.string(),
});

export const CostSourceEnum = z.enum(["engine", "catalog", "none"]);
export type CostSource = z.infer<typeof CostSourceEnum>;

/** cost_source — откуда цена: сообщил движок, посчитана по каталогу моделей или цены нет. */
export const UsageSchema = UsageFieldsSchema.extend({ run_id: z.number().int(), cost_source: CostSourceEnum.optional() });
export type Usage = z.infer<typeof UsageSchema>;

export const UsageByEnum = z.enum(["task", "agent", "engine", "model", "day"]);
export type UsageBy = z.infer<typeof UsageByEnum>;

/** Разрезы расхода API: кроме UsageBy — проект, корневая задача с подзадачами и отдельный запуск. */
export const UsageCutEnum = z.enum([...UsageByEnum.options, "project", "feature", "run"]);
export type UsageCut = z.infer<typeof UsageCutEnum>;

/** Период расхода: текущая неделя лимита (по умолчанию), прошлая неделя, всё время. */
export const UsagePeriodEnum = z.enum(["week", "prev_week", "all"]);
export type UsagePeriod = z.infer<typeof UsagePeriodEnum>;

const UsageTotalSchema = z.object({
  runs: Count,
  tokens: Count,
  output: Count,
  cost_usd: z.number().min(0),
  seconds: Count,
  /** Сумма процентов недельного лимита по запускам; null — не посчитать (нет лимита и снимков). */
  week_pct: z.number().min(0).nullable().optional(),
  /** Хоть один запуск посчитан по оценке, а не по снимку лимита движка. */
  estimate: z.boolean().optional(),
});

export const UsageRowSchema = UsageTotalSchema.extend({ key: z.string() });
export type UsageRow = z.infer<typeof UsageRowSchema>;

/** Недельный лимит движка: сколько ушло и осталось в процентах, когда сбрасывается и откуда взято. */
export const UsageLimitSchema = z.object({
  engine: z.string(),
  used_pct: z.number().min(0).nullable(),
  left_pct: z.number().min(0).nullable(),
  resets_at: DateTimeSecSchema.nullable(),
  source: z.enum(["engine", "estimate"]).nullable(),
});
export type UsageLimit = z.infer<typeof UsageLimitSchema>;

export const UsageSummarySchema = z.object({
  total: UsageTotalSchema,
  failed: Count,
  rows: z.array(UsageRowSchema),
  limits: z.array(UsageLimitSchema).optional(),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const DaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Сверка расхода за день по движку: наша цена, цена ccusage и расхождение в % от ccusage (null — у ccusage 0). */
export const UsageReconcileRowSchema = z.object({
  day: DaySchema,
  engine: z.string(),
  ours_usd: z.number().min(0),
  ccusage_usd: z.number().min(0),
  diff_pct: z.number().nullable(),
  checked: DateTimeSecSchema,
});
export type UsageReconcileRow = z.infer<typeof UsageReconcileRowSchema>;

/** Порог расхождения цены дня с ccusage (%, по модулю) и минимальная разница в $ (отсекает шум малых сумм). */
export const COST_DRIFT_PCT = 10;
export const COST_DRIFT_MIN_USD = 0.5;

/** Значимое расхождение цены последнего полного дня с ccusage. */
export const CostDriftSchema = z.object({
  day: DaySchema,
  engine: z.string(),
  ours_usd: z.number().min(0),
  ccusage_usd: z.number().min(0),
  diff_pct: z.number().nullable(),
  checked: DateTimeSecSchema,
});
export type CostDrift = z.infer<typeof CostDriftSchema>;

/** Ответ сверки: нет `ccusage` в PATH — `{ available: false }`, без строк. */
export const UsageReconcileSchema = z.object({
  available: z.boolean(),
  rows: z.array(UsageReconcileRowSchema).optional(),
  drift: CostDriftSchema.nullable().optional(),
});
export type UsageReconcile = z.infer<typeof UsageReconcileSchema>;
