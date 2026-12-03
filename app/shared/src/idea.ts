import { z } from "zod";
import { RoleKeySchema } from "./role.ts";
import { DateTimeSecSchema } from "./run.ts";

// Идея — единый взгляд на чат идеи, оркестр, план и быструю задачу: одна строка на всю цепочку
// чат → оркестр (source_id) → план (plan_id) → задачи.

const Id = z.number().int();
const Count = z.number().int().min(0);

/** Этап идеи: обсуждение · итог · план · задачи · готово · сбой · остановлена. */
export const IdeaStageSchema = z.enum(["discuss", "summary", "plan", "tasks", "done", "failed", "stopped"]);
export type IdeaStage = z.infer<typeof IdeaStageSchema>;

/** Чего идея ждёт от владельца: ответа на вопрос, решения по итогу, одобрения команды или плана, разбора сбоя. */
export const IdeaWaitingKindSchema = z.enum(["owner_question", "summary", "team_approval", "plan_approval", "role_failed", "failed"]);
export type IdeaWaitingKind = z.infer<typeof IdeaWaitingKindSchema>;

export const IdeaWaitingSchema = z.object({
  kind: IdeaWaitingKindSchema,
  text: z.string(),
});
export type IdeaWaiting = z.infer<typeof IdeaWaitingSchema>;

export const IdeaLinksSchema = z.object({
  /** Чат идеи (orchestras.kind = 'idea'). */
  chat: Id.nullable(),
  /** Оркестр (orchestras.kind = 'build'). */
  orchestra: Id.nullable(),
  plan: Id.nullable(),
  /** Главная задача оркестра или быстрой задачи. */
  main_task: z.string().min(1).nullable(),
});
export type IdeaLinks = z.infer<typeof IdeaLinksSchema>;

/** Ключ идеи: `orchestra:<id>` (корень цепочки — чат или оркестр) или `plan:<id>` (план без оркестра). */
export const IdeaKeySchema = z.string().regex(/^(orchestra|plan):\d+$/);

export const IdeaSchema = z.object({
  /** `orchestra:<id>` (корень цепочки — чат или оркестр) или `plan:<id>` (план без оркестра). */
  key: IdeaKeySchema,
  project_id: Id,
  project_name: z.string(),
  title: z.string(),
  stage: IdeaStageSchema,
  waiting: IdeaWaitingSchema.nullable(),
  /** Последнее сообщение чата (оркестра, если чат передан). */
  last: z.object({ author: z.string(), text: z.string() }).nullable(),
  /** Строка раздела «Вывод» итога; нет итога — null. */
  outcome: z.string().nullable(),
  roles: z.array(z.object({ key: RoleKeySchema, title: z.string() })),
  /** Полная цена, $: чат и оркестр (все сборки), lead плана, задачи плана и их проверки. */
  cost_total: z.number().min(0),
  tasks_total: Count,
  tasks_merged: Count,
  links: IdeaLinksSchema,
  updated: DateTimeSecSchema,
  /** Когда идея отправлена в архив; не в архиве — null. */
  archived_at: DateTimeSecSchema.nullable().optional(),
});
export type Idea = z.infer<typeof IdeaSchema>;

/** GET /api/ideas: `project` — только один проект, `stage` — этап, `waiting=1` — только ждущие владельца, `archived=1` — только архивные. */
export const IdeaListQuerySchema = z.object({
  project: z.coerce.number().int().positive().optional(),
  stage: IdeaStageSchema.optional(),
  waiting: z.enum(["0", "1"]).optional(),
  archived: z.enum(["0", "1"]).optional(),
});
export type IdeaListQuery = z.infer<typeof IdeaListQuerySchema>;
