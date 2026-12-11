import { z } from "zod";
import { ComplexitySchema, TaskIdSchema } from "./task.ts";
import { RoutingRuleSchema } from "./routing.ts";

// своё, а не из run.ts: routing.ts берёт отсюда сводку, а run.ts сам импортирует routing.ts — без цикла
const DateTimeSecSchema = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

// Экзамен модели на своих задачах: влитые задачи проекта повторяются новой моделью от состояния main
// до задачи, результат сравнивается с влитым диффом. Ничего не вливается и не пушится.

const Count = z.number().int().min(0);

export const EXAM_SIZE_MIN = 5;
export const EXAM_SIZE_MAX = 30;
export const EXAM_DEFAULT_BUDGET_USD = 10;
/** Общий предел исполнителей на машину: экзамен ждёт, пока живых исполнителей пула и экзаменов меньше. */
export const EXAM_MACHINE_SLOTS = 2;

const AreaSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

export const StartExamSchema = z.object({
  engine: z.string().trim().min(1),
  model: z.string().trim().min(1),
  size: z.number().int().min(EXAM_SIZE_MIN).max(EXAM_SIZE_MAX),
  complexity: ComplexitySchema.optional(),
  /** Вид работы (area задач): экзамен только на задачах этого вида. */
  area: AreaSchema.optional(),
  budget_usd: z.number().positive().max(1000).optional(),
});
export type StartExam = z.infer<typeof StartExamSchema>;

export const ExamStatusSchema = z.enum(["running", "finished", "stopped", "failed"]);
export type ExamStatus = z.infer<typeof ExamStatusSchema>;

/** pending — ждёт очереди; skipped — не запускалась (экзамен остановлен); error — сбой подготовки или движка. */
export const ExamItemStatusSchema = z.enum(["pending", "running", "done", "error", "skipped"]);
export type ExamItemStatus = z.infer<typeof ExamItemStatusSchema>;

/** Чем модель закончила: done/hold — команда доски (только записана), none — ни того ни другого. */
export const ExamOutcomeSchema = z.enum(["done", "hold", "none"]);
export type ExamOutcome = z.infer<typeof ExamOutcomeSchema>;

export const ExamItemSchema = z.object({
  id: z.number().int(),
  exam_id: z.number().int(),
  task_id: TaskIdSchema,
  title: z.string(),
  complexity: ComplexitySchema,
  /** Вид работы задачи; у старых данных null. */
  area: z.string().nullable().optional(),
  /** Коммит слияния задачи; база экзамена — его первый родитель. */
  merged: z.string(),
  status: ExamItemStatusSchema,
  outcome: ExamOutcomeSchema.nullable(),
  outcome_text: z.string(),
  /** null — check не запускался (пустой или задача не дошла). */
  check_ok: z.boolean().nullable(),
  check_output: z.string(),
  files_expected: Count,
  files_actual: Count,
  files_matched: Count,
  /** Совпавшие файлы / объединение файлов влитого и экзаменного диффа, 0..1; null — оба диффа пусты. */
  file_match: z.number().min(0).max(1).nullable(),
  /** Строк изменено в экзамене / во влитом диффе; null — влитый дифф без строк. */
  size_ratio: z.number().min(0).nullable(),
  /** Прошла: модель закрыла задачу (done), check не упал, дифф не пуст. */
  passed: z.boolean(),
  tokens: Count,
  cost_usd: z.number().min(0),
  seconds: Count,
  error: z.string(),
  started: DateTimeSecSchema.nullable(),
  finished: DateTimeSecSchema.nullable(),
});
export type ExamItem = z.infer<typeof ExamItemSchema>;

/** Сводка «модель × сложность». */
export const ExamSummaryRowSchema = z.object({
  engine: z.string(),
  model: z.string(),
  complexity: ComplexitySchema,
  passed: Count,
  total: Count,
  avg_cost_usd: z.number().min(0),
  avg_seconds: z.number().min(0),
});
export type ExamSummaryRow = z.infer<typeof ExamSummaryRowSchema>;

export const ExamSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  engine: z.string(),
  model: z.string(),
  size: Count,
  complexity: ComplexitySchema.nullable(),
  area: z.string().nullable().optional(),
  /** Серия, в которой запущен экзамен; у старых экзаменов null. */
  series_id: z.number().int().nullable().optional(),
  budget_usd: z.number().min(0),
  status: ExamStatusSchema,
  reason: z.string(),
  cost_usd: z.number().min(0),
  started: DateTimeSecSchema,
  finished: DateTimeSecSchema.nullable(),
  items: z.array(ExamItemSchema),
  summary: z.array(ExamSummaryRowSchema),
});
export type Exam = z.infer<typeof ExamSchema>;


const ModelPairSchema = z.object({ engine: z.string().trim().min(1), model: z.string().trim().min(1) });

/** Серия экзаменов: каждая модель × каждый вид работы, с общим потолком расхода. */
export const StartExamSeriesSchema = z.object({
  models: z.array(ModelPairSchema).min(1).max(6),
  /** Пусто или не задано — все виды с достаточным числом влитых задач. */
  areas: z.array(AreaSchema).optional(),
  size: z.number().int().min(EXAM_SIZE_MIN).max(EXAM_SIZE_MAX).default(EXAM_SIZE_MIN),
  budget_usd: z.number().positive().max(1000).default(EXAM_DEFAULT_BUDGET_USD),
});
export type StartExamSeries = z.infer<typeof StartExamSeriesSchema>;

export const ExamSeriesStatusSchema = z.enum(["running", "finished", "stopped", "failed"]);
export type ExamSeriesStatus = z.infer<typeof ExamSeriesStatusSchema>;

export const ExamSeriesSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  models: z.array(ModelPairSchema),
  areas: z.array(z.string()),
  size: Count,
  budget_usd: z.number().min(0),
  status: ExamSeriesStatusSchema,
  reason: z.string(),
  cost_usd: z.number().min(0),
  exam_ids: z.array(z.number().int()),
  started: DateTimeSecSchema,
  finished: DateTimeSecSchema.nullable(),
});
export type ExamSeries = z.infer<typeof ExamSeriesSchema>;

/** Отчёт «вид работы × модель»: экзамен и реальные задачи рядом; null — данных нет. */
export const ModelAreaReportRowSchema = z.object({
  area: z.string(),
  engine: z.string(),
  model: z.string(),
  exam: z
    .object({
      passed: Count,
      total: Count,
      avg_file_match: z.number().min(0).max(1).nullable(),
      avg_cost_usd: z.number().min(0),
      avg_seconds: z.number().min(0),
    })
    .nullable(),
  real: z
    .object({
      tasks: Count,
      avg_returns: z.number().min(0),
      avg_cost_usd: z.number().min(0),
      avg_seconds: z.number().min(0),
    })
    .nullable(),
});
export type ModelAreaReportRow = z.infer<typeof ModelAreaReportRowSchema>;

export const ModelAreaReportSchema = z.array(ModelAreaReportRowSchema);
export type ModelAreaReport = z.infer<typeof ModelAreaReportSchema>;

/** Предложение правила by_area. z.lazy: routing.ts импортирует этот файл, цикл. */
export const RuleProposalSchema = z.object({
  area: z.string(),
  engine: z.string(),
  model: z.string(),
  current: z.lazy(() => RoutingRuleSchema).nullable(),
  reason: z.string(),
});
export type RuleProposal = z.infer<typeof RuleProposalSchema>;

export const ApplyRuleProposalSchema = z.object({
  area: AreaSchema,
  engine: z.string().trim().min(1),
  model: z.string().trim().min(1),
});
export type ApplyRuleProposal = z.infer<typeof ApplyRuleProposalSchema>;
