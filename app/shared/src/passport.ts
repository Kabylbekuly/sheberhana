import { z } from "zod";
import {
  PROJECT_DESCRIPTION_MAX,
  PROJECT_GOAL_MAX,
  PROJECT_RULES_MAX,
  PROJECT_STACK_MAX,
  ProjectLinkSchema,
  ProjectReadinessSchema,
} from "./project.ts";
import { ProjectPreviewSchema } from "./preview.ts";
import { DateTimeSchema } from "./task.ts";

// Паспорт проекта: сводка одним ответом, давность и черновик от модели.

/** Поля паспорта, которые черновик может предложить и владелец — принять. */
export const PassportFieldSchema = z.enum(["description", "stack", "goal", "rules"]);
export type PassportField = z.infer<typeof PassportFieldSchema>;

export const PASSPORT_DRAFT_WHY_MAX = 500;
export const PASSPORT_DRAFT_DONE_MAX = 20;
export const PASSPORT_DONE_ITEM_MAX = 300;

/** Команды проверки и подготовки проекта. */
export const PassportCommandsSchema = z.object({
  check: z.string(),
  check_fast: z.string(),
  setup: z.string(),
});

/** Правила процесса из `.sheberhana/WORKFLOW.md` главной ветки. */
export const PassportWorkflowSchema = z.object({
  exists: z.boolean(),
  branch: z.string(),
  /** «Готово, когда». */
  done: z.array(z.string()),
  /** Защищённые пути. */
  protected: z.array(z.string()),
  /** Ошибки чтения и разбора файла. */
  errors: z.array(z.string()),
});
export type PassportWorkflow = z.infer<typeof PassportWorkflowSchema>;

/** Давность паспорта. */
export const PassportFreshnessSchema = z.object({
  /** Когда меняли любое поле паспорта; null — ни разу после появления этой записи. */
  updated: DateTimeSchema.nullable(),
  /** Задач влито с тех пор (при `updated = null` — всего влито). */
  merged_since: z.number().int().min(0),
});
export type PassportFreshness = z.infer<typeof PassportFreshnessSchema>;

export const PassportSchema = z.object({
  project_id: z.number().int(),
  name: z.string(),
  description: z.string(),
  stack: z.array(z.string()),
  goal: z.string(),
  rules: z.string(),
  links: z.array(ProjectLinkSchema),
  commands: PassportCommandsSchema,
  preview: ProjectPreviewSchema.nullable(),
  workflow: PassportWorkflowSchema,
  conflict_zones: z.array(z.string()),
  append_only: z.array(z.string()),
  readiness: ProjectReadinessSchema,
  freshness: PassportFreshnessSchema,
  /** Есть сохранённый черновик, который ждёт решения владельца. */
  has_draft: z.boolean(),
});
export type Passport = z.infer<typeof PassportSchema>;

const why = z.string().trim().max(PASSPORT_DRAFT_WHY_MAX);

/** Предложение модели: значение и «почему». */
export const PassportProposalSchema = <T extends z.ZodType>(value: T) => z.object({ value, why });

export const PassportDraftBodySchema = z.object({
  description: PassportProposalSchema(z.string().trim().min(1).max(PROJECT_DESCRIPTION_MAX)).optional(),
  stack: PassportProposalSchema(z.array(z.string().trim().min(1).max(100)).max(PROJECT_STACK_MAX)).optional(),
  goal: PassportProposalSchema(z.string().trim().min(1).max(PROJECT_GOAL_MAX)).optional(),
  rules: PassportProposalSchema(z.string().trim().min(1).max(PROJECT_RULES_MAX)).optional(),
  /** Пункты «готово, когда» для WORKFLOW.md: сервис их не применяет, владелец переносит сам. */
  done: PassportProposalSchema(z.array(z.string().trim().min(1).max(PASSPORT_DONE_ITEM_MAX)).max(PASSPORT_DRAFT_DONE_MAX)).optional(),
});
export type PassportDraftBody = z.infer<typeof PassportDraftBodySchema>;

export const PassportDraftSchema = PassportDraftBodySchema.extend({
  project_id: z.number().int(),
  created: DateTimeSchema,
  engine: z.string(),
  model: z.string().nullable(),
  run_id: z.number().int().nullable(),
});
export type PassportDraft = z.infer<typeof PassportDraftSchema>;

/** Тело POST …/passport/draft: движок и модель необязательны. */
export const PassportDraftRequestSchema = z.object({
  engine: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});
export type PassportDraftRequest = z.infer<typeof PassportDraftRequestSchema>;

export const PassportAcceptSchema = z.object({
  fields: z.array(PassportFieldSchema).min(1).max(PassportFieldSchema.options.length),
});
export type PassportAccept = z.infer<typeof PassportAcceptSchema>;
