import { z } from "zod";
import { ComplexitySchema, DateTimeSchema, LensKeySchema } from "./task.ts";
import { ProjectPreviewSchema } from "./preview.ts";

/** Линзы проекта: без повторов; пустой список — линзы выключены. */
const ReviewLensesSchema = z
  .array(LensKeySchema)
  .refine((v) => new Set(v).size === v.length, { message: "линзы не должны повторяться" });

// Паспорт проекта — короткая постоянная справка для агентов: что это, на чём, к чему идём, какие правила.
// Подробности остаются в базе знаний.

export const PROJECT_DESCRIPTION_MAX = 2000;
export const PROJECT_GOAL_MAX = 1000;
export const PROJECT_RULES_MAX = 4000;
export const PROJECT_STACK_MAX = 20;
export const PROJECT_LINKS_MAX = 10;
export const MAX_RUNNERS_MIN = 1;
export const MAX_RUNNERS_MAX = 10;
export const DEFAULT_MAX_RUNNERS = 5;

/** Ссылка проекта: только http:// и https://. */
export const ProjectLinkSchema = z.object({
  label: z.string().trim().min(1).max(100),
  url: z
    .string()
    .trim()
    .max(2000)
    .regex(/^https?:\/\/\S+$/i, "Ссылка должна начинаться с http:// или https://"),
});
export type ProjectLink = z.infer<typeof ProjectLinkSchema>;

const DescriptionSchema = z.string().max(PROJECT_DESCRIPTION_MAX);
const StackListSchema = z.array(z.string().trim().min(1).max(100)).max(PROJECT_STACK_MAX);
const GoalSchema = z.string().max(PROJECT_GOAL_MAX);
const RulesSchema = z.string().max(PROJECT_RULES_MAX);
const LinksSchema = z.array(ProjectLinkSchema).max(PROJECT_LINKS_MAX);
const MaxRunnersSchema = z.number().int().min(MAX_RUNNERS_MIN).max(MAX_RUNNERS_MAX);
const BudgetSchema = z.number().positive();
const ClonePathsSchema = z.array(z.string().min(1).refine(
  (p) => !p.startsWith("/") && !p.includes("\\") && !p.includes("\0") &&
    p.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git"),
  "нужен относительный путь внутри репозитория",
));
/**
 * Файлы «только дописывать» (например, app/shared/src/index.ts с export-строками): пересечение задач только по ним
 * не держит задачу; слияние таких файлов — union через .gitattributes репозитория.
 */
export const APPEND_ONLY_MAX = 50;
const AppendOnlySchema = ClonePathsSchema.max(APPEND_ONLY_MAX);

// --- выбор агента безымянным исполнителем
// Таблица по умолчанию и правило «область → роль» — в server/src/runner/pick-agent.ts;
// снаружи пакета схемы доступны как ProjectSchema.shape.agent_pick / area_roles.

/**
 * Как безымянный исполнитель выбирает агента перед задачей: off — никак (как раньше), role — агент роли
 * на модели по правилам сложности, rotate — агенты роли по очереди, чтобы набрать сравнение моделей.
 */
export const AgentPickSchema = z.enum(["off", "role", "rotate"]);
export type AgentPick = z.infer<typeof AgentPickSchema>;

/** Область задачи: латиница в верхнем регистре, цифры, подчёркивание (SERVER, WEB, DOCS). */
export const AREA_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
export const AREA_ROLES_MAX = 50;
const AreaKeySchema = z.string().regex(AREA_KEY_RE, "область — латиница в верхнем регистре, цифры и _");
const AreaRoleKeySchema = z.string().regex(/^[a-z][a-z0-9-]*$/, "роль — ключ роли: латиница, цифры и дефис");
/** Область задачи → ключ роли (roles.key). */
export const AreaRolesSchema = z
  .record(AreaKeySchema, AreaRoleKeySchema)
  .refine((v) => Object.keys(v).length <= AREA_ROLES_MAX, { message: `не больше ${AREA_ROLES_MAX} областей` });
export type AreaRoles = z.infer<typeof AreaRolesSchema>;

/** Поля паспорта в запросе создания: у всех есть значения по умолчанию. */
const profileFields = {
  description: DescriptionSchema.default(""),
  stack: StackListSchema.default([]),
  goal: GoalSchema.default(""),
  rules: RulesSchema.default(""),
  links: LinksSchema.default([]),
  max_runners: MaxRunnersSchema.default(DEFAULT_MAX_RUNNERS),
  /** Потолок расхода запуска по умолчанию, $; нет поля — потолка нет. */
  default_budget_usd: BudgetSchema.optional(),
};

export const ProjectSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path: z.string().startsWith("/"),
  main_branch: z.string().default("main"),
  check: z.string(),
  /**
   * Быстрая проверка исполнителя на закрытии задачи (шаблон: {main} — основная ветка). Пусто — на закрытии полный
   * check. Слияние всегда гоняет полный check. Сервис отдаёт всегда; нет поля — пусто.
   */
  check_fast: z.string().optional(),
  /**
   * Проверка при слиянии: задана — гоняется на слитом дереве каждой задачи (упала — один повтор), дерево,
   * прошедшее только проверку закрытия, проверенным не считается; фоновый полный прогон не идёт.
   * Пусто — слияние гоняет check задачи, как раньше. Сервис отдаёт всегда; нет поля — пусто.
   */
  merge_check: z.string().optional(),
  setup: z.string(),
  clone_paths: ClonePathsSchema.optional(),
  /** Пути «только дописывать»; сервис отдаёт всегда, нет поля — пусто. */
  append_only: AppendOnlySchema.optional(),
  conflict_zones: z.array(z.string()),
  /** Префиксы команд, которые модели-исполнителю можно запускать в Bash (как kit/commands.txt). */
  commands: z.array(z.string()).default([]),
  review: z.boolean(),
  auto_merge: z.boolean(),
  merge_mode: z.enum(["local", "pr"]).optional(),
  /** Автоплей: проект сам делает задачи из очереди, пока они есть; нет поля — off. */
  auto_start: z.boolean().optional(),
  /**
   * Синхронизация с удалённым репозиторием (origin): перед слиянием подтянуть origin/<основная ветка>,
   * после слияния отправить её туда. Нет поля — off.
   */
  push_after_merge: z.boolean().optional(),
  /**
   * Режим цепочки: зависимая задача стартует от ветки невлитой предыдущей, линзы и слияние — один раз в конце
   * цепочки. Сервис отдаёт поле только включённым; нет поля — выключен.
   */
  chain_mode: z.boolean().optional(),
  created: DateTimeSchema,
  /** Отключён (архив): скрыт из списка и шапки; репозиторий и задачи не трогаются; нет поля — не отключён. */
  archived: z.boolean().optional(),
  // Паспорт. Сервис отдаёт все поля, кроме default_budget_usd без потолка: значения по умолчанию
  // ставят миграция и db/projects.ts (description, goal, rules — "", stack и links — [], max_runners — 2).
  // В схеме поля необязательны, чтобы разбор не менял прежние ответы.
  description: DescriptionSchema.optional(),
  stack: StackListSchema.optional(),
  goal: GoalSchema.optional(),
  rules: RulesSchema.optional(),
  links: LinksSchema.optional(),
  max_runners: MaxRunnersSchema.optional(),
  /** Потолок расхода запуска по умолчанию, $; нет поля — потолка нет. */
  default_budget_usd: BudgetSchema.optional(),
  /** Выбор агента безымянным исполнителем; сервис отдаёт всегда, нет поля — off. */
  // (в схеме необязательны, как поля паспорта: прежние литералы проекта остаются корректными)
  agent_pick: AgentPickSchema.optional(),
  /** Область задачи → ключ роли; сервис отдаёт всегда, нет поля — DEFAULT_AREA_ROLES. */
  area_roles: AreaRolesSchema.optional(),
  /**
   * Линзы «охотников за багами» перед проверкой или слиянием; сервис отдаёт всегда (по умолчанию
   * security, errors, tests), пустой список — выключены.
   */
  review_lenses: ReviewLensesSchema.optional(),
  /** С какой сложности задачи включаются линзы; сервис отдаёт всегда, по умолчанию hard. */
  review_lenses_from: ComplexitySchema.optional(),
  /** Команда предпросмотра задачи (dev-сервер в рабочей копии); сервис отдаёт всегда, null — не настроен. */
  preview: ProjectPreviewSchema.nullable().optional(),
});
export type Project = z.infer<typeof ProjectSchema>;

/** Ключи паспорта. */
export type ProjectProfileKey = keyof typeof profileFields;
/** Тип с необязательными полями паспорта: прежние литералы остаются корректными. */
export type WithOptionalProfile<T extends Partial<Record<ProjectProfileKey, unknown>>> = Omit<T, ProjectProfileKey> &
  Partial<Pick<T, ProjectProfileKey & keyof T>>;
/** Паспорт с подставленными значениями по умолчанию. */
export type ProjectProfile = Pick<z.infer<typeof CreateProjectSchema>, ProjectProfileKey>;

/** Паспорт проекта со значениями по умолчанию для отсутствующих полей. */
export function projectProfile(p: Partial<Project>): ProjectProfile {
  const out: ProjectProfile = {
    description: p.description ?? "",
    stack: p.stack ?? [],
    goal: p.goal ?? "",
    rules: p.rules ?? "",
    links: p.links ?? [],
    max_runners: p.max_runners ?? DEFAULT_MAX_RUNNERS,
  };
  if (p.default_budget_usd !== undefined) out.default_budget_usd = p.default_budget_usd;
  return out;
}

export const CreateProjectSchema = z.object({
  name: z.string().min(1),
  path: z.string().startsWith("/"),
  main_branch: z.string().default("main"),
  check: z.string().default(""),
  check_fast: z.string().optional(),
  merge_check: z.string().optional(),
  setup: z.string().default(""),
  clone_paths: ClonePathsSchema.optional(),
  append_only: AppendOnlySchema.optional(),
  conflict_zones: z.array(z.string()).default([]),
  commands: z.array(z.string().trim().min(1)).default([]),
  review: z.boolean().default(false),
  auto_merge: z.boolean().default(false),
  merge_mode: z.enum(["local", "pr"]).optional(),
  /** Нет поля — режим цепочки выключен. */
  chain_mode: z.boolean().optional(),
  /** Нет поля — по умолчанию (security, errors, tests). */
  review_lenses: ReviewLensesSchema.optional(),
  /** Нет поля — hard. */
  review_lenses_from: ComplexitySchema.optional(),
  /** Нет поля или null — предпросмотр не настроен. */
  preview: ProjectPreviewSchema.nullable().optional(),
  ...profileFields,
});
export type CreateProject = WithOptionalProfile<z.infer<typeof CreateProjectSchema>>;

/** Пробный проект первого запуска (POST /api/projects/demo): язык текстов задачи и проекта. */
export const DemoProjectRequestSchema = z.object({ lang: z.enum(["ru", "en"]).default("ru") });
export type DemoProjectRequest = z.infer<typeof DemoProjectRequestSchema>;

export const DemoProjectResultSchema = z.object({
  project: ProjectSchema,
  /** Пробная задача проекта. */
  task_id: z.string(),
  /** false — демо-проект уже был подключён: он возвращается как есть, новой задачи нет. */
  created: z.boolean(),
  /** Исполнитель, взявший пробную задачу. */
  runner: z.string().optional(),
  /** Почему исполнитель не запущен: задача ждёт в очереди. */
  warning: z.string().optional(),
});
export type DemoProjectResult = z.infer<typeof DemoProjectResultSchema>;

export const UpdateProjectSchema = z.object({
  name: z.string().min(1).optional(),
  path: z.string().startsWith("/").optional(),
  main_branch: z.string().optional(),
  check: z.string().optional(),
  /** "" — убрать быструю проверку. */
  check_fast: z.string().optional(),
  /** "" — убрать проверку при слиянии (слияние гоняет check задачи). */
  merge_check: z.string().optional(),
  setup: z.string().optional(),
  clone_paths: ClonePathsSchema.optional(),
  /** Список целиком; [] — убрать. */
  append_only: AppendOnlySchema.optional(),
  conflict_zones: z.array(z.string()).optional(),
  commands: z.array(z.string().trim().min(1)).optional(),
  review: z.boolean().optional(),
  auto_merge: z.boolean().optional(),
  merge_mode: z.enum(["local", "pr"]).optional(),
  auto_start: z.boolean().optional(),
  push_after_merge: z.boolean().optional(),
  chain_mode: z.boolean().optional(),
  archived: z.boolean().optional(),
  description: DescriptionSchema.optional(),
  stack: StackListSchema.optional(),
  goal: GoalSchema.optional(),
  rules: RulesSchema.optional(),
  links: LinksSchema.optional(),
  max_runners: MaxRunnersSchema.optional(),
  /** null — убрать потолок. */
  default_budget_usd: BudgetSchema.nullable().optional(),
  agent_pick: AgentPickSchema.optional(),
  /** Таблица целиком; null — вернуть по умолчанию. */
  area_roles: AreaRolesSchema.nullable().optional(),
  /** [] — выключить линзы. */
  review_lenses: ReviewLensesSchema.optional(),
  review_lenses_from: ComplexitySchema.optional(),
  /** null — убрать предпросмотр. */
  preview: ProjectPreviewSchema.nullable().optional(),
});
export type UpdateProject = z.infer<typeof UpdateProjectSchema>;

// --- готовность проекта к работе агентов

export const ReadinessKeySchema = z.enum(["description", "goal", "check", "rules", "kb", "agents"]);
export type ReadinessKey = z.infer<typeof ReadinessKeySchema>;

export const READINESS_LABEL: Record<ReadinessKey, string> = {
  description: "Описание заполнено",
  goal: "Цель задана",
  check: "Команда проверки задана",
  rules: "Правила для агентов заданы",
  kb: "В базе знаний есть страницы",
  agents: "Есть хотя бы один агент",
};

export const ReadinessItemSchema = z.object({
  key: ReadinessKeySchema,
  label: z.string(),
  done: z.boolean(),
});
export type ReadinessItem = z.infer<typeof ReadinessItemSchema>;

export const ProjectReadinessSchema = z.object({
  items: z.array(ReadinessItemSchema),
  /** Сколько пунктов выполнено. */
  done: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type ProjectReadiness = z.infer<typeof ProjectReadinessSchema>;

/** Факты вне проекта: передаёт вызывающий. */
export interface ReadinessFacts {
  /** Страниц базы знаний проекта (без корзины). */
  kb_pages: number;
  /** Агентов в сервисе. */
  agents: number;
}

const filled = (s: string | undefined): boolean => (s ?? "").trim() !== "";

export function projectReadiness(
  project: Pick<Project, "check" | "description" | "goal" | "rules">,
  facts: ReadinessFacts,
): ProjectReadiness {
  const done: Record<ReadinessKey, boolean> = {
    description: filled(project.description),
    goal: filled(project.goal),
    check: filled(project.check),
    rules: filled(project.rules),
    kb: facts.kb_pages > 0,
    agents: facts.agents > 0,
  };
  const items = ReadinessKeySchema.options.map((key) => ({ key, label: READINESS_LABEL[key], done: done[key] }));
  return { items, done: items.filter((i) => i.done).length, total: items.length };
}

// Правила процесса в репозитории: `.sheberhana/WORKFLOW.md` главной ветки (front matter + текст правил).

/** Путь файла правил от корня репозитория. */
export const WORKFLOW_PATH = ".sheberhana/WORKFLOW.md";

export const WorkflowSchema = z.object({
  /** Определение готовности: пункты попадают в «## Критерии готовности» каждой задачи и проверяются при закрытии. */
  done: z.array(z.string()),
  /** Пути, которые не меняет ни один scope: изменение → отказ закрытия. */
  protected: z.array(z.string()),
  hooks: z.object({
    /** Команда в рабочей копии перед запуском агента. */
    before_run: z.string(),
    /** Команда после закрытия, до check. */
    after_done: z.string(),
  }),
  /** Текст правил после front matter: целиком идёт в задание агента разделом «Правила проекта». */
  text: z.string(),
});
export type Workflow = z.infer<typeof WorkflowSchema>;

/** Ответ GET /api/projects/:id/workflow. */
export const ProjectWorkflowSchema = z.object({
  path: z.string(),
  /** Ветка, из которой прочитан файл (главная ветка проекта). */
  branch: z.string(),
  exists: z.boolean(),
  /** Разобранный файл; файла нет — null. */
  workflow: WorkflowSchema.nullable(),
  /** Ошибки разбора; разобранная часть всё равно действует. */
  errors: z.array(z.string()),
});
export type ProjectWorkflow = z.infer<typeof ProjectWorkflowSchema>;

/** Запись настройки git, которую сторожит сервис (git/guard.ts): секретное значение замаскировано, сравнение — по hash. */
export const GitGuardEntrySchema = z.object({ key: z.string(), value: z.string(), hash: z.string() });
export type GitGuardEntry = z.infer<typeof GitGuardEntrySchema>;

/** Сторож git проекта: доверенный набор опасных ключей настройки репозитория и чем от него отличается текущая. */
export const GitGuardViewSchema = z.object({
  /** null — набор ещё не запомнен (проверки не было) */
  trusted: z.array(GitGuardEntrySchema).nullable(),
  current: z.array(GitGuardEntrySchema),
  /** опасные ключи текущей настройки, которых нет в доверенном наборе: из-за них отказ «не удалось создать worktree» */
  added: z.array(GitGuardEntrySchema),
  /** ключи доверенного набора, которых уже нет */
  removed: z.array(GitGuardEntrySchema),
  trusted_at: z.string().nullable(),
  /** набор запомнен сам при первой проверке и владельцем ещё не подтверждён */
  trusted_auto: z.boolean(),
  /** смена path (не первая автоматическая инициализация) ждёт подтверждения владельца; в прежних ответах поля нет — false */
  pending_accept: z.boolean().default(false),
});
export type GitGuardView = z.infer<typeof GitGuardViewSchema>;
