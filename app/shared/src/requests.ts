import { z } from "zod";
import { StarsSchema } from "./rating.ts";
import { ComplexitySchema, PrioritySchema, TaskIdSchema, TaskSchema } from "./task.ts";

export const CreateTaskSchema = z.object({
  id: TaskIdSchema,
  title: z.string(),
  priority: PrioritySchema.default("P2"),
  draft: z.boolean().optional(),
  scope: z.array(z.string()).optional(),
  depends_on: z.array(z.string()).optional(),
  check: z.string().optional(),
  engine: z.string().optional(),
  model: z.string().optional(),
  complexity: ComplexitySchema.optional(),
  estimate_min: z.number().int().min(1).optional(),
  max_turns: z.number().int().optional(),
  parent_id: TaskIdSchema.optional(),
  body: z.string().optional(),
  /** Галочки строгости (TaskSchema): нет — false; verify_agent нет — true при сложности hard. */
  strict_tests: z.boolean().optional(),
  strict_security: z.boolean().optional(),
  verify_agent: z.boolean().optional(),
});
export type CreateTask = z.infer<typeof CreateTaskSchema>;

export const UpdateTaskSchema = z.object({
  title: z.string().optional(),
  priority: PrioritySchema.optional(),
  scope: z.array(z.string()).optional(),
  depends_on: z.array(z.string()).optional(),
  check: z.string().optional(),
  engine: z.string().optional(),
  model: z.string().optional(),
  /** null — убрать сложность (станет «обычная»). */
  complexity: ComplexitySchema.nullable().optional(),
  /** null — убрать оценку. */
  estimate_min: z.number().int().min(1).nullable().optional(),
  max_turns: z.number().int().optional(),
  /** null — отвязать от родителя. */
  parent_id: TaskIdSchema.nullable().optional(),
  body: z.string().optional(),
  strict_tests: z.boolean().optional(),
  strict_security: z.boolean().optional(),
  verify_agent: z.boolean().optional(),
});
export type UpdateTask = z.infer<typeof UpdateTaskSchema>;

export const NoteSchema = z.object({ who: z.string(), text: z.string().min(1) });
export type Note = z.infer<typeof NoteSchema>;

export const TakeSchema = z.object({ agent: z.string(), force: z.boolean().optional() });
export type Take = z.infer<typeof TakeSchema>;

export const HoldSchema = z.object({ reason: z.string().min(1) });
export type Hold = z.infer<typeof HoldSchema>;

/** Вариантов у вопроса агента (sheber ask) — не больше. */
export const QUESTION_OPTIONS_MAX = 4;

/**
 * Ответ владельца на вопрос агента: option — номер варианта с 1, text — свой ответ (или пояснение к варианту).
 * Нужно хотя бы одно из двух.
 */
export const AnswerTaskSchema = z
  .object({
    option: z.number().int().min(1).max(QUESTION_OPTIONS_MAX).optional(),
    text: z.string().optional(),
  })
  .refine((a) => a.option !== undefined || (a.text ?? "").trim() !== "", { message: "нужен вариант (option) или текст ответа (text)" });
export type AnswerTask = z.infer<typeof AnswerTaskSchema>;

/** Закрыть без выполнения: причина обязательна. */
export const ArchiveSchema = z.object({ reason: z.string().min(1) });
export type Archive = z.infer<typeof ArchiveSchema>;

/** Ответ архивации: left_worktree — рабочая копия с несохранёнными изменениями оставлена как есть. */
export const ArchiveResultSchema = TaskSchema.extend({ left_worktree: z.boolean() });
export type ArchiveResult = z.infer<typeof ArchiveResultSchema>;

export const ReleaseSchema =z.object({ reason: z.string().optional() });
export type Release = z.infer<typeof ReleaseSchema>;

export const ReviewTakeSchema = z.object({
  agent: z.string(),
  id: TaskIdSchema.optional(),
  area: z.string().optional(),
});
export type ReviewTake = z.infer<typeof ReviewTakeSchema>;

/** stars — необязательная оценка проверяющего 1–5; без звёзд одобрение как раньше. */
export const ApproveSchema = z.object({ agent: z.string(), text: z.string().optional(), stars: StarsSchema.optional() });
export type Approve = z.infer<typeof ApproveSchema>;

export const RejectSchema = z.object({ agent: z.string(), text: z.string().min(1) });
export type Reject = z.infer<typeof RejectSchema>;

export const StartRunnersSchema = z.object({
  count: z.number().int().min(1).max(20),
  area: z.string().optional(),
  engine: z.string().optional(),
  budget_usd: z.number().positive().optional(),
  budget_tokens: z.number().int().positive().optional(),
  auto_merge: z.boolean().optional(),
});
export type StartRunners = z.infer<typeof StartRunnersSchema>;

export const StartAgentSchema = z.object({
  agent_id: z.number().int(),
  area: z.string().optional(),
  auto_merge: z.boolean().optional(),
});
export type StartAgent = z.infer<typeof StartAgentSchema>;

export const StopRunnersSchema = z.object({ name: z.string().optional() });
export type StopRunners = z.infer<typeof StopRunnersSchema>;

export const NextSchema = z.object({ agent: z.string(), area: z.string().optional() });
export type Next = z.infer<typeof NextSchema>;

export const DoneSchema = z.object({ force: z.boolean().optional() });
export type Done = z.infer<typeof DoneSchema>;

/** Запрос на расширение scope активной задачи свободным путём без паузы. */
export const ExpandScopeSchema = z.object({
  path: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  who: z.string().optional(),
});
export type ExpandScope = z.infer<typeof ExpandScopeSchema>;

/** Ответ на расширение scope активной задачи. */
export const ExpandScopeResultSchema = z.object({
  ok: z.literal(true),
  path: z.string(),
  task: TaskSchema,
  message: z.string(),
});
export type ExpandScopeResult = z.infer<typeof ExpandScopeResultSchema>;

/** Создание найденной по ходу работы задачи без прерывания текущей (`sheber discover`). */
export const DiscoverTaskSchema = z.object({
  title: z.string().trim().min(1),
  scope: z.array(z.string()).default([]),
  body: z.string().optional(),
  priority: PrioritySchema.optional(),
  area: z.string().regex(/^[A-Z]+$/).optional(),
  who: z.string().optional(),
});
export type DiscoverTask = z.infer<typeof DiscoverTaskSchema>;

/** Ответ на создание найденной задачи (`sheber discover`). */
export const DiscoverTaskResultSchema = z.object({
  ok: z.literal(true),
  task: TaskSchema,
  source_task_id: TaskIdSchema,
  message: z.string(),
});
export type DiscoverTaskResult = z.infer<typeof DiscoverTaskResultSchema>;

export const MergeRequestSchema = z.object({ id: TaskIdSchema.optional() });
export type MergeRequest = z.infer<typeof MergeRequestSchema>;

export const ReapSchema = z.object({ minutes: z.number().int().min(0).optional() });
export type Reap = z.infer<typeof ReapSchema>;

export const CheckResultSchema = z.object({ ok: z.boolean(), skipped: z.boolean(), output: z.string() });
export type CheckResult = z.infer<typeof CheckResultSchema>;

export const StartRunnersResultSchema = z.object({
  started: z.array(z.string()),
  warning: z.string().optional(),
});
export type StartRunnersResult = z.infer<typeof StartRunnersResultSchema>;

/** Тело POST …/tasks/:id/start (необязательное): release — сначала выпустить черновик в очередь. */
export const StartTaskSchema = z.object({ release: z.boolean().optional() });
export type StartTask = z.infer<typeof StartTaskSchema>;

/** Запуск исполнителя на одну задачу: имя исполнителя; задача — как была до взятия (в new). */
export const StartTaskResultSchema = z.object({ task: TaskSchema, runner: z.string() });
export type StartTaskResult = z.infer<typeof StartTaskResultSchema>;

export const MergeResultSchema = z.object({
  id: TaskIdSchema,
  result: z.enum(["merged", "bounced", "skipped"]),
  sha: z.string().optional(),
  message: z.string(),
});
export type MergeResult = z.infer<typeof MergeResultSchema>;
