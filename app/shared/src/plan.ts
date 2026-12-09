import { z } from "zod";
import { TaskSchema } from "./task.ts";
import { DateTimeSecSchema, RunSchema, UsageSchema } from "./run.ts";
import { KbFillSectionStateSchema } from "./kb.ts";

const Count = z.number().int().min(0);

export const PlanStatusSchema = z.enum(["running", "ready", "approved", "discarded", "failed", "stopped"]);
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

export const PLAN_STATUS_LABEL: Record<PlanStatus, string> = {
  running: "идёт планирование",
  ready: "ждёт утверждения",
  approved: "утверждён",
  discarded: "отклонён",
  failed: "не удалось",
  stopped: "остановлен",
};

/**
 * Вид плана: обычное планирование задач, черновик базы знаний по идее,
 * быстрая задача (текст владельца → одна главная задача и её подзадачи)
 * или «Наполнить базу» (роли пишут разделы базы знаний по репозиторию).
 */
export const PlanKindSchema = z.enum(["tasks", "kb_draft", "task", "kb_fill"]);
export type PlanKind = z.infer<typeof PlanKindSchema>;

/** Ошибка разбора файла задачи, который предложила lead-модель. */
export const PlanFileErrorSchema = z.object({
  file: z.string(),
  text: z.string(),
});
export type PlanFileError = z.infer<typeof PlanFileErrorSchema>;

export const PlanSchema = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  goal: z.string(),
  /** Короткое название (до 60 символов); у старых планов — первая фраза цели. */
  title: z.string().max(60).optional(),
  kind: PlanKindSchema,
  status: PlanStatusSchema,
  engine: z.string(),
  model: z.string().optional(),
  max_turns: z.number().int(),
  run_id: z.number().int().nullable(),
  summary: z.string(),
  questions: z.string(),
  error: z.string(),
  file_errors: z.array(PlanFileErrorSchema),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
  /** Рой (быстрая задача): сколько исполнителей одновременно; нет — 1, обычный порядок. */
  parallel: z.number().int().min(1).max(5).optional(),
  /** Когда план утверждён; нет — не утверждён или утверждён до появления поля. */
  approved_at: DateTimeSecSchema.optional(),
  /** Когда влита последняя задача плана (у роя — последняя подзадача); нет — работа ещё идёт или её не было. */
  swarm_finished: DateTimeSecSchema.optional(),
  /** Итоговое состояние «готово»: план утверждён и все его задачи влиты; нет — ещё не готов. */
  done: z.literal(true).optional(),
  /** «Наполнить базу»: потолок расхода плана, USD; нет — без потолка или другой вид плана. */
  budget_usd: z.number().positive().optional(),
  /** «Наполнить базу»: разделы и их запуски; у прочих видов нет. */
  fill: z.array(KbFillSectionStateSchema).optional(),
});
export type Plan = z.infer<typeof PlanSchema>;

/** Наибольшее число исполнителей роя на одну главную задачу. */
export const SWARM_MAX_PARALLEL = 5;
/** Окончание ID сборочной подзадачи роя: «<ID главной>_ASSEMBLE». */
export const SWARM_ASSEMBLE_SUFFIX = "_ASSEMBLE";

/** Сколько планов одного проекта идут одновременно. */
export const MAX_RUNNING_PLANS = 3;

export const CreatePlanSchema = z.object({
  goal: z.string().trim().min(1).max(20000),
  engine: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  max_turns: z.number().int().min(10).max(400).optional(),
});
export type CreatePlan = z.infer<typeof CreatePlanSchema>;

/** Переименование плана владельцем. */
export const RenamePlanSchema = z.object({
  title: z.string().trim().min(1).max(60),
});
export type RenamePlan = z.infer<typeof RenamePlanSchema>;

/** Быстрая задача: пара строк владельца, дальше техлид пишет задачу и подзадачи. */
export const QuickTaskSchema = z.object({
  text: z.string().trim().min(1).max(5000),
  engine: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  /** Рой: больше 1 — подзадачи делают до стольких исполнителей одновременно. */
  parallel: z.number().int().min(1).max(5).optional(),
});
export type QuickTask = z.infer<typeof QuickTaskSchema>;

/** Задача плана с текстом (для «стало» у быстрой задачи). */
export const PlanTaskWithBodySchema = TaskSchema.extend({ body: z.string() });
export type PlanTaskWithBody = z.infer<typeof PlanTaskWithBodySchema>;

/** «Было → стало» у плана вида task: текст владельца, главная задача и её подзадачи. */
export const QuickTaskViewSchema = z.object({
  /** Было: текст владельца (= goal плана). */
  text: z.string(),
  /** Стало: главная задача; null — техлид ещё не написал или задач нет. */
  main: PlanTaskWithBodySchema.nullable(),
  subtasks: z.array(PlanTaskWithBodySchema),
});
export type QuickTaskView = z.infer<typeof QuickTaskViewSchema>;

export const PlanIssueKindSchema = z.enum(["scope_overlap", "missing_dep", "cycle", "no_scope", "no_criteria", "chain_too_long"]);
export type PlanIssueKind = z.infer<typeof PlanIssueKindSchema>;

export const PlanIssueSchema = z.object({
  kind: PlanIssueKindSchema,
  level: z.enum(["error", "warning"]),
  task_ids: z.array(z.string()).min(1),
  text: z.string(),
});
export type PlanIssue = z.infer<typeof PlanIssueSchema>;

export const PlanListItemSchema = PlanSchema.extend({
  tasks_total: Count,
  tasks_draft: Count,
  run: RunSchema.nullable(),
  usage: UsageSchema.nullable(),
  /** Сумма оценок задач плана, минут; оценок нет — нет поля. */
  estimate_sum_min: z.number().int().optional(),
  /** Сумма фактов закрытых задач плана, минут; ни одна не закрыта — нет поля. */
  actual_sum_min: z.number().int().optional(),
});
export type PlanListItem = z.infer<typeof PlanListItemSchema>;

/**
 * Сколько задач плана пойдёт параллельно: уровни по depends_on, внутри уровня — волны без пересечения scope
 * (пути append_only проекта не в счёт). Задачи в цикле зависимостей не считаются.
 */
export const PlanParallelismSchema = z.object({
  /** Наибольшее число задач, которые можно вести одновременно. */
  width: Count,
  /** Сколько волн подряд нужно, чтобы пройти план. */
  levels: Count,
  /** Готовая строка: «параллельно: до N задач, уровней: K». */
  text: z.string(),
  /** Число задач в самой длинной цепочке depends_on внутри плана. */
  critical_path: Count.optional(),
  /** Сумма estimate (минуты) по самой длинной по минутам цепочке. */
  critical_minutes: Count.optional(),
});
export type PlanParallelism = z.infer<typeof PlanParallelismSchema>;

export const PlanDetailSchema = PlanListItemSchema.extend({
  tasks: z.array(TaskSchema),
  issues: z.array(PlanIssueSchema),
  /** Ширина плана; задач нет — нет поля. */
  parallelism: PlanParallelismSchema.optional(),
  /** Только у плана вида task: «было → стало». */
  quick: QuickTaskViewSchema.optional(),
});
export type PlanDetail = z.infer<typeof PlanDetailSchema>;

export const PlanApproveResultSchema = z.object({
  plan: PlanSchema,
  published: z.array(z.string()),
  left: z.array(z.object({ id: z.string(), text: z.string() })),
});
export type PlanApproveResult = z.infer<typeof PlanApproveResultSchema>;

export const PlanDiscardResultSchema = z.object({
  plan: PlanSchema,
  deleted: z.array(z.string()),
});
export type PlanDiscardResult = z.infer<typeof PlanDiscardResultSchema>;
