import { z } from "zod";
import { AttentionKindSchema } from "./dashboard.ts";
import type { AttentionKind } from "./dashboard.ts";
import { EngineNameSchema } from "./quota.ts";
import { DateTimeSecSchema } from "./run.ts";
import { TaskIdSchema } from "./task.ts";

// Автопилот проекта: сервис сам разбирает пункты «Ждёт меня», которые можно решить без владельца,
// и пишет каждое решение в журнал (autopilot_actions) с возможностью отмены.

export const DEFAULT_AUTOPILOT_PLAN_MAX = 8;
export const DEFAULT_AUTOPILOT_HOURLY_MAX = 20;
export const AUTOPILOT_PLAN_MAX_MIN = 1;
export const AUTOPILOT_PLAN_MAX_MAX = 50;
export const AUTOPILOT_HOURLY_MAX_MIN = 1;
export const AUTOPILOT_HOURLY_MAX_MAX = 100;

/** Кто действует от имени автопилота (who в событиях задач и журнале). */
export const AUTOPILOT_WHO = "autopilot";

/** Виды пунктов «Ждёт меня», которые всегда остаются владельцу. */
export const AUTOPILOT_NEVER = ["mcp_request", "budget_stop", "fuse"] as const satisfies readonly AttentionKind[];
/** Виды пунктов «Ждёт меня», которые решает только судья и только при включённом judge_questions. */
export const AUTOPILOT_JUDGE_KINDS = ["question"] as const satisfies readonly AttentionKind[];
/** Виды пауз («Ждёт меня»), которые разбирает автопилот пауз. */
export const AUTOPILOT_HOLD_KINDS = ["question", "hold", "stalled", "check_failed"] as const satisfies readonly AttentionKind[];
/** Минимальная уверенность судьи (0..1), при которой он отвечает сам; ниже — остаётся владельцу. */
export const AUTOPILOT_JUDGE_MIN_CONFIDENCE = 0.7;
/** Виды пунктов, о которых автопилот только сообщает, не действуя. */
export const AUTOPILOT_NOTIFY_ONLY = ["run_silent", "engine_limit", "cost_drift"] as const satisfies readonly AttentionKind[];

const PlanMax = z.number().int().min(AUTOPILOT_PLAN_MAX_MIN).max(AUTOPILOT_PLAN_MAX_MAX);
const HourlyMax = z.number().int().min(AUTOPILOT_HOURLY_MAX_MIN).max(AUTOPILOT_HOURLY_MAX_MAX);

/** Настройка автопилота проекта; нет записи — выключен с умолчаниями (судья вопросов включён). */
export const AutopilotSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  plan_max: PlanMax.default(DEFAULT_AUTOPILOT_PLAN_MAX),
  hourly_max: HourlyMax.default(DEFAULT_AUTOPILOT_HOURLY_MAX),
  /** Почему сервис выключил автопилот сам; пусто — выключен владельцем или включён. */
  disabled_reason: z.string().default(""),
  /** Решать вопросы исполнителей через судью (работает независимо от enabled; нет поля — включено). */
  judge_questions: z.boolean().prefault(true).optional(),
});
export type AutopilotSettings = z.infer<typeof AutopilotSettingsSchema>;

/** Правка настройки владельцем: всё необязательно; disabled_reason ставит только сервис. */
export const UpdateAutopilotSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    plan_max: PlanMax.optional(),
    hourly_max: HourlyMax.optional(),
    judge_questions: z.boolean().optional(),
  })
  .strict();
export type UpdateAutopilotSettings = z.infer<typeof UpdateAutopilotSettingsSchema>;

export const AutopilotActionKindSchema = z.enum([
  "answer_kb_question",
  "approve_plan",
  "merge",
  "approve_merge",
  "retry_strong",
  "return_to_source",
  "retry_fallback",
  "switch_to_claude",
  "judge_answer",
  "judge_permission",
  "retry_env",
  "repair_env",
  "rewrite_card",
  "recheck_sandbox",
  "close_owner_todo",
]);
export type AutopilotActionKind = z.infer<typeof AutopilotActionKindSchema>;

export const AutopilotActionStatusSchema = z.enum(["ok", "failed"]);
export type AutopilotActionStatus = z.infer<typeof AutopilotActionStatusSchema>;

/** Структурированная запись судьи в журнале автопилота (действие judge_answer). */
export const AutopilotJudgeSchema = z.object({
  question: z.string(),
  options: z.array(z.string()),
  answer: z.string(),
  /** Номер выбранного варианта с 1; нет — свободный ответ. */
  option: z.number().int().min(1).optional(),
  engine: EngineNameSchema,
  model: z.string().optional(),
  reason: z.string(),
  confidence: z.number().min(0).max(1),
});
export type AutopilotJudge = z.infer<typeof AutopilotJudgeSchema>;

/** Решение автопилота по одному пункту «Ждёт меня» — до исполнения. */
export const AutopilotDecisionSchema = z.object({
  action: AutopilotActionKindSchema,
  item_kind: AttentionKindSchema,
  /** Ключ пункта: повтор того же ключа в проекте не исполняется второй раз. */
  item_key: z.string().min(1),
  project_id: z.number().int().positive(),
  task_id: TaskIdSchema.optional(),
  plan_id: z.number().int().positive().optional(),
  question_id: z.number().int().positive().optional(),
  /** Ответ на вопрос базы знаний (answer_kb_question). */
  answer: z.string().optional(),
  /** Задача-источник, куда вернуть работу (return_to_source). */
  source_task_id: TaskIdSchema.optional(),
  engine: EngineNameSchema.optional(),
  model: z.string().optional(),
  /** Движок исполнителя, задавшего вопрос (для выбора другого движка/модели судьи). */
  asker_engine: EngineNameSchema.optional(),
  /** Модель исполнителя, задавшего вопрос. */
  asker_model: z.string().optional(),
  /** Почему автопилот так решил — строка для журнала. */
  reason: z.string(),
});
export type AutopilotDecision = z.infer<typeof AutopilotDecisionSchema>;

/** Запись журнала решений автопилота. */
export const AutopilotActionSchema = z.object({
  id: z.number().int().positive(),
  project_id: z.number().int().positive(),
  item_kind: z.string(),
  action: AutopilotActionKindSchema,
  task_id: z.string().nullable(),
  plan_id: z.number().int().nullable(),
  question_id: z.number().int().nullable(),
  item_key: z.string(),
  text: z.string(),
  status: AutopilotActionStatusSchema,
  error: z.string(),
  created: DateTimeSecSchema,
  undone_at: DateTimeSecSchema.nullable(),
  undone_by: z.string().nullable(),
  /** Есть данные для отмены, действие ещё не отменено и прошло успешно. */
  undoable: z.boolean(),
  /** Запись судьи для действия judge_answer; null или отсутствует — не судья. */
  judge: AutopilotJudgeSchema.nullable().optional(),
});
export type AutopilotAction = z.infer<typeof AutopilotActionSchema>;
