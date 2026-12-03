import { z } from "zod";
import { AgentRoleSchema } from "./agent.ts";
import { RoleKeySchema } from "./role.ts";
import { DateTimeSecSchema } from "./run.ts";

const Id = z.number().int();

export const OrchestraKindSchema = z.enum(["build", "idea"]);
export type OrchestraKind = z.infer<typeof OrchestraKindSchema>;

export const ORCHESTRA_GOAL_MAX = 2000;
export const ORCHESTRA_MAX_ROUNDS_MIN = 1;
export const ORCHESTRA_MAX_ROUNDS_MAX = 50;
export const ORCHESTRA_DEFAULT_MAX_ROUNDS = 12;
export const ORCHESTRA_DEFAULT_MAX_COST = 5;
export const ORCHESTRA_MESSAGE_TEXT_MAX = 20_000;
/** Рой из итога чата: сколько исполнителей одновременно (`parallel` плана). */
export const ORCHESTRA_SWARM_PARALLEL = 2;

export const OrchestraStatusSchema = z.enum([
  "running",
  "paused",
  "summary",
  "approved",
  "swarm",
  "done",
  "stopped",
  "failed",
]);
export type OrchestraStatus = z.infer<typeof OrchestraStatusSchema>;

export const OrchestraBuildStatusSchema = z.enum([
  "running",
  "paused",
  "summary",
  "approved",
  "rebuilt",
  "stopped",
]);
export type OrchestraBuildStatus = z.infer<typeof OrchestraBuildStatusSchema>;

export const OrchestraPhaseSchema = z.enum(["need", "build", "curate", "review"]);
export type OrchestraPhase = z.infer<typeof OrchestraPhaseSchema>;

export const OrchestraMessageKindSchema = z.enum(["message", "question", "decision", "task", "system"]);
export type OrchestraMessageKind = z.infer<typeof OrchestraMessageKindSchema>;

/** Автор сообщения в чате оркестра: ключ роли, `orchestrator` или `owner`. */
export const OrchestraMessageAuthorSchema = z.union([
  z.literal("orchestrator"),
  z.literal("owner"),
  RoleKeySchema,
]);
export type OrchestraMessageAuthor = z.infer<typeof OrchestraMessageAuthorSchema>;

export const OrchestraSchema = z.object({
  kind: OrchestraKindSchema.optional(),
  source_id: Id.nullable().optional(),
  id: Id,
  project_id: Id,
  goal: z.string().min(1),
  status: OrchestraStatusSchema,
  autopilot: z.boolean(),
  autopilot_swarm: z.boolean(),
  max_rounds: z
    .number()
    .int()
    .min(ORCHESTRA_MAX_ROUNDS_MIN)
    .max(ORCHESTRA_MAX_ROUNDS_MAX)
    .default(ORCHESTRA_DEFAULT_MAX_ROUNDS),
  max_cost: z.number().positive().default(ORCHESTRA_DEFAULT_MAX_COST),
  plan_id: Id.nullable(),
  main_task_id: z.string().min(1).nullable(),
  /** Отчёт оркестра (Markdown); пусто — пока не написан. */
  report: z.string(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type Orchestra = z.infer<typeof OrchestraSchema>;

export const OrchestraSopDraftSchema = z.object({
  revision: z.number().int().nonnegative(),
  spec: z.array(z.string()),
  contract: z.array(z.string()),
  tasks: z.array(z.string()),
});
export type OrchestraSopDraft = z.infer<typeof OrchestraSopDraftSchema>;

export const OrchestraBuildSchema = z.object({
  id: Id,
  orchestra_id: Id,
  number: z.number().int().min(1),
  status: OrchestraBuildStatusSchema,
  summary: z.string(),
  sop_draft: OrchestraSopDraftSchema.optional(),
  /** ТЗ из итога обсуждения (Markdown). */
  spec: z.string(),
  /** Контракт между частями (Markdown). */
  contract: z.string(),
  /** План задач, собранный из итога этой сборки. */
  plan_id: Id.nullable(),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type OrchestraBuild = z.infer<typeof OrchestraBuildSchema>;

export const OrchestraRoleSchema = z.object({
  id: Id,
  build_id: Id,
  key: RoleKeySchema,
  title: z.string().min(1),
  rights: AgentRoleSchema,
  instruction: z.string(),
  agent_id: Id.nullable(),
  phase: OrchestraPhaseSchema,
  knowledge: z.array(z.string()),
  from_role: RoleKeySchema.nullable(),
});
export type OrchestraRole = z.infer<typeof OrchestraRoleSchema>;

export const OrchestraMessageSchema = z.object({
  id: Id,
  build_id: Id,
  author: OrchestraMessageAuthorSchema,
  /** Список ключей ролей-получателей; пусто — всем. */
  to: z.array(RoleKeySchema),
  kind: OrchestraMessageKindSchema,
  text: z.string(),
  reply_to: Id.nullable(),
  blocking: z.boolean(),
  round: z.number().int().min(0),
  run_id: Id.nullable(),
  /** Задача, о которой спрашивает исполнитель (куратор); null — обычное сообщение чата. */
  task_id: z.string().min(1).nullable(),
  created: DateTimeSecSchema,
});
export type OrchestraMessage = z.infer<typeof OrchestraMessageSchema>;

export const CreateOrchestraSchema = z.object({
  kind: OrchestraKindSchema.default("build"),
  goal: z.string().trim().min(1).max(ORCHESTRA_GOAL_MAX),
  autopilot: z.boolean().default(false),
  autopilot_swarm: z.boolean().default(false),
  max_rounds: z
    .number()
    .int()
    .min(ORCHESTRA_MAX_ROUNDS_MIN)
    .max(ORCHESTRA_MAX_ROUNDS_MAX)
    .default(ORCHESTRA_DEFAULT_MAX_ROUNDS),
  max_cost: z.number().positive().default(ORCHESTRA_DEFAULT_MAX_COST),
});
export type CreateOrchestra = z.infer<typeof CreateOrchestraSchema>;
export type CreateOrchestraInput = z.input<typeof CreateOrchestraSchema>;

export const IdeaToOrchestraSchema = z.object({
  goal: z.string().trim().min(1).max(ORCHESTRA_GOAL_MAX).optional(),
});

export const OwnerMessageSchema = z.object({
  text: z.string().trim().min(1).max(ORCHESTRA_MESSAGE_TEXT_MAX),
  /** Список ключей ролей-получателей; пусто — всем. */
  to: z.array(RoleKeySchema).default([]),
  /** Ответ на сообщение чата (например на блокирующий вопрос владельцу). */
  reply_to: Id.optional(),
});
export type OwnerMessage = z.infer<typeof OwnerMessageSchema>;
export type OwnerMessageInput = z.input<typeof OwnerMessageSchema>;

/** Строка списка оркестров проекта. */
export const OrchestraListItemSchema = z.object({
  kind: OrchestraKindSchema.optional(),
  source_id: Id.nullable().optional(),
  id: Id,
  goal: z.string(),
  status: OrchestraStatusSchema,
  /** Номер текущей (последней) сборки чата. */
  build: z.number().int().min(1),
  messages: z.number().int().min(0),
  created: DateTimeSecSchema,
  updated: DateTimeSecSchema,
});
export type OrchestraListItem = z.infer<typeof OrchestraListItemSchema>;

/** Этап для полосы сверху: роли · что нужно · как сделать · итог · рой · отчёт. */
export const OrchestraStageSchema = z.enum(["team", "need", "build", "summary", "swarm", "report"]);
export type OrchestraStage = z.infer<typeof OrchestraStageSchema>;

/** Состояние сборки итога в план задач. */
export const OrchestraResultStateSchema = z.enum(["none", "running", "ready", "failed"]);
export type OrchestraResultState = z.infer<typeof OrchestraResultStateSchema>;

export const OrchestraResultSchema = z.object({
  state: OrchestraResultStateSchema,
  plan_id: Id.nullable(),
  error: z.string(),
});
export type OrchestraResult = z.infer<typeof OrchestraResultSchema>;

/** Ответ GET /api/orchestras/:id: оркестр, выбранная сборка, все сборки, роли и сообщения выбранной. */
export const OrchestraDetailSchema = z.object({
  orchestra: OrchestraSchema,
  build: OrchestraBuildSchema,
  builds: z.array(z.object({ number: z.number().int().min(1), status: OrchestraBuildStatusSchema })),
  roles: z.array(OrchestraRoleSchema),
  messages: z.array(OrchestraMessageSchema),
  stage: OrchestraStageSchema.default("team"),
  /** Кто сейчас пишет: ключи ролей или `orchestrator`. */
  writing: z.array(z.string()).default([]),
  /** Расход $ по ключу роли в выбранной сборке. */
  spent: z.record(z.string(), z.number()).default({}),
  /** Расход $ всего оркестра. */
  spent_total: z.number().default(0),
  result: OrchestraResultSchema.default({ state: "none", plan_id: null, error: "" }),
});
export type OrchestraDetail = z.infer<typeof OrchestraDetailSchema>;

export const ORCHESTRA_REPLY_TEXT_MAX = 4000;

/**
 * Файл `reply-<раунд>-<ключ>.json`: один ход роли в чате.
 * Адресаты — обычные строки: неверный адресат не роняет весь ответ, его отбрасывает разбор (reply.ts).
 */
export const OrchestraReplySchema = z.object({
  text: z.string().trim().min(1, "пустой текст ответа").max(ORCHESTRA_REPLY_TEXT_MAX, "текст длиннее 4000 символов"),
  to: z.array(z.string()).default([]),
  decisions: z.array(z.string().trim().min(1)).default([]),
  tasks: z.array(z.object({ to: z.string(), text: z.string().trim().min(1) })).default([]),
  questions: z
    .array(z.object({ to: z.string(), text: z.string().trim().min(1), blocking: z.boolean().default(false) }))
    .default([]),
});
export type OrchestraReply = z.infer<typeof OrchestraReplySchema>;

export const ORCHESTRA_SPEAKERS_MAX = 3;

/**
 * Файл `next-<раунд>.json`: решение оркестра-модератора на раунд — либо кому дать слово
 * (1–3 роли текущей части), либо часть закончена и есть её итог. Ровно одно из двух.
 */
export const OrchestraNextSchema = z
  .object({
    speakers: z
      .array(
        z.object({
          role: z.string().trim().min(1, "не указан ключ роли"),
          about: z.string().trim().default(""),
        }),
      )
      .max(ORCHESTRA_SPEAKERS_MAX, "слово можно дать не больше трёх ролей сразу")
      .optional(),
    phase_done: z.object({ summary: z.string().trim().min(1, "пустой итог части") }).optional(),
  })
  .superRefine((v, ctx) => {
    const speakers = v.speakers !== undefined && v.speakers.length > 0;
    if (speakers && v.phase_done) {
      ctx.addIssue({ code: "custom", path: [], message: "нужно что-то одно: speakers или phase_done" });
    } else if (!speakers && !v.phase_done) {
      ctx.addIssue({ code: "custom", path: [], message: "нужен speakers (1–3 роли) или phase_done" });
    }
  });
export type OrchestraNext = z.infer<typeof OrchestraNextSchema>;

/** Модель роли в команде: движок и id модели из каталога. */
export const OrchestraTeamModelSchema = z.object({
  engine: z.string().trim().min(1, "не указан движок модели"),
  id: z.string().trim().min(1, "не указан id модели"),
});
export type OrchestraTeamModel = z.infer<typeof OrchestraTeamModelSchema>;

/** Роль в `team.json` (и тело добавления роли владельцем). */
export const OrchestraTeamRoleSchema = z.object({
  key: RoleKeySchema,
  title: z.string().trim().min(1, "пустое название роли"),
  rights: AgentRoleSchema,
  phase: OrchestraPhaseSchema,
  /** Инструкция под цель этого оркестра. */
  instruction: z.string().trim().min(1, "пустая инструкция роли"),
  /** Ключ роли из справочника; нет — роль придумана оркестром. */
  from_role: RoleKeySchema.nullable().default(null),
  model: OrchestraTeamModelSchema,
  /** Что роли прочитать: «kb:<id>» — страница базы знаний, остальное — путь в проекте. */
  knowledge: z.array(z.string().trim().min(1)).default([]),
  /** Одна строка: зачем роль. */
  why: z.string().trim().min(1, "не сказано, зачем роль"),
});
export type OrchestraTeamRole = z.infer<typeof OrchestraTeamRoleSchema>;

/** Файл `team.json`: не меньше одной роли `need` и одной `build`, ключи уникальны. */
export const OrchestraTeamSchema = z
  .object({ roles: z.array(OrchestraTeamRoleSchema) })
  .superRefine((team, ctx) => {
    const seen = new Set<string>();
    team.roles.forEach((r, i) => {
      if (seen.has(r.key)) {
        ctx.addIssue({ code: "custom", path: ["roles", i, "key"], message: `ключ роли «${r.key}» повторяется` });
      }
      seen.add(r.key);
    });
    if (!team.roles.some((r) => r.phase === "need")) {
      ctx.addIssue({ code: "custom", path: ["roles"], message: "нужна хотя бы одна роль фазы need («что нужно»)" });
    }
    if (!team.roles.some((r) => r.phase === "build")) {
      ctx.addIssue({ code: "custom", path: ["roles"], message: "нужна хотя бы одна роль фазы build («как сделать»)" });
    }
  });
export type OrchestraTeam = z.infer<typeof OrchestraTeamSchema>;

/** PATCH /api/orchestras/:id/roles/:key — правка роли владельцем до одобрения команды. */
export const UpdateOrchestraRoleSchema = z
  .object({
    instruction: z.string().trim().min(1).optional(),
    model: OrchestraTeamModelSchema.optional(),
    knowledge: z.array(z.string().trim().min(1)).optional(),
    phase: OrchestraPhaseSchema.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "нечего менять" });
export type UpdateOrchestraRole = z.infer<typeof UpdateOrchestraRoleSchema>;

/** PATCH /api/orchestras/:id — настройки оркестра. */
export const UpdateOrchestraSchema = z
  .object({
    autopilot: z.boolean().optional(),
    autopilot_swarm: z.boolean().optional(),
    max_rounds: z.number().int().min(ORCHESTRA_MAX_ROUNDS_MIN).max(ORCHESTRA_MAX_ROUNDS_MAX).optional(),
    max_cost: z.number().positive().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "нечего менять" });
export type UpdateOrchestra = z.infer<typeof UpdateOrchestraSchema>;

/** Пересборка чата: продолжить с правками или заново. */
export const RebuildOrchestraSchema = z.object({
  mode: z.enum(["continue", "fresh"]),
  text: z.string().trim().max(ORCHESTRA_MESSAGE_TEXT_MAX).default(""),
});
export type RebuildOrchestra = z.infer<typeof RebuildOrchestraSchema>;
export type RebuildOrchestraInput = z.input<typeof RebuildOrchestraSchema>;
