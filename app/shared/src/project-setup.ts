import { z } from "zod";
import { ProjectReadinessSchema, ProjectSchema } from "./project.ts";import { TaskIdSchema, TaskStatusSchema } from "./task.ts";

/** Папка в обзоре файловой системы; git — в ней есть .git. */
export const DirEntrySchema = z.object({
  name: z.string(),
  path: z.string().startsWith("/"),
  git: z.boolean(),
});
export type DirEntry = z.infer<typeof DirEntrySchema>;

export const DirListingSchema = z.object({
  path: z.string(),
  /** null у "/". */
  parent: z.string().nullable(),
  home: z.string(),
  entries: z.array(DirEntrySchema),
  truncated: z.boolean(),
});
export type DirListing = z.infer<typeof DirListingSchema>;

/** Предложение настройки; why — по какому файлу определено, пусто — нечего предложить. */
export const SuggestionSchema = <T extends z.ZodTypeAny>(valueSchema: T) =>
  z.object({ value: valueSchema, why: z.string() });
export const StringSuggestionSchema = SuggestionSchema(z.string());
export type StringSuggestion = z.infer<typeof StringSuggestionSchema>;
export const ListSuggestionSchema = SuggestionSchema(z.array(z.string()));
export type ListSuggestion = z.infer<typeof ListSuggestionSchema>;

export const StackKindSchema = z.enum(["npm", "pnpm", "yarn", "flutter", "dart", "composer", "pytest", "cargo", "go"]);
export type StackKind = z.infer<typeof StackKindSchema>;

export const StackSchema = z.object({
  /** "" — корень репозитория, иначе подпапка, например "backend". */
  dir: z.string(),
  kind: StackKindSchema,
  why: z.string(),
});
export type Stack = z.infer<typeof StackSchema>;

const CountSchema = z.number().int().min(0);

export const KitCountsSchema = z.object({
  new: CountSchema,
  work: CountSchema,
  review: CountSchema,
  hold: CountSchema,
  done: CountSchema,
  old: CountSchema,
});
export type KitCounts = z.infer<typeof KitCountsSchema>;

/** Доска kit в папке sheberhana/ репозитория; notes — пояснения по-русски. */
export const KitBoardSchema = z.object({
  counts: KitCountsSchema,
  commands: z.array(z.string()),
  check: z.string().nullable(),
  setup: z.string().nullable(),
  notes: z.array(z.string()),
});
export type KitBoard = z.infer<typeof KitBoardSchema>;

export const ProjectInspectionSchema = z.object({
  /** Путь как прислали. */
  path: z.string(),
  exists: z.boolean(),
  is_dir: z.boolean(),
  is_git: z.boolean(),
  /** Корень git-репозитория, если путь внутри репозитория. */
  root: z.string().nullable(),
  is_root: z.boolean(),
  current_branch: z.string().nullable(),
  /** До 20 путей из git status. */
  dirty: z.array(z.string()),
  dirty_count: CountSchema,
  connected: z.object({ id: z.number().int(), name: z.string(), archived: z.boolean() }).nullable(),
  stacks: z.array(StackSchema),
  kit: KitBoardSchema.nullable(),
  suggest: z.object({
    name: StringSuggestionSchema,
    main_branch: StringSuggestionSchema,
    check: StringSuggestionSchema,
    setup: StringSuggestionSchema,
    commands: ListSuggestionSchema,
    conflict_zones: ListSuggestionSchema,
  }),
  warnings: z.array(z.string()),
  /** Черновик `.sheberhana/WORKFLOW.md` по осмотру папки; файл уже есть или папки нет — поля нет. */
  workflow_draft: z.string().optional(),
});
export type ProjectInspection =z.infer<typeof ProjectInspectionSchema>;

export const InspectRequestSchema = z.object({ path: z.string().startsWith("/") });
export type InspectRequest = z.infer<typeof InspectRequestSchema>;

export const TryCheckSchema = z.object({
  path: z.string().startsWith("/"),
  check: z.string().trim().min(1),
  timeout_sec: z.number().int().min(1).max(600).default(120),
});
export type TryCheck = z.infer<typeof TryCheckSchema>;

export const TryCheckResultSchema = z.object({
  ok: z.boolean(),
  code: z.number().int().nullable(),
  timed_out: z.boolean(),
  seconds: z.number().min(0),
  output: z.string(),
});
export type TryCheckResult = z.infer<typeof TryCheckResultSchema>;

export const KitImportResultSchema = z.object({
  imported: z.array(
    z.object({
      id: TaskIdSchema,
      status: TaskStatusSchema,
      /** Папка kit: new|work|… */
      from: z.string(),
    }),
  ),
  skipped: z.array(
    z.object({
      /** Путь от корня репозитория, например "sheberhana/done/X.md". */
      file: z.string(),
      reason: z.string(),
    }),
  ),
});
export type KitImportResult = z.infer<typeof KitImportResultSchema>;

export const TaskCountsSchema = z.object({
  draft: CountSchema,
  new: CountSchema,
  work: CountSchema,
  review: CountSchema,
  hold: CountSchema,
  done: CountSchema,
  old: CountSchema,
});
export type TaskCounts = z.infer<typeof TaskCountsSchema>;

export const ProjectOverviewSchema = ProjectSchema.extend({
  path_exists: z.boolean(),
  current_branch: z.string().nullable(),
  counts: TaskCountsSchema,
  /** Живые исполнители проекта. */
  runners: CountSchema,
  /** Готовность к работе агентов; сервис отдаёт у каждого проекта (в схеме необязательна, как поля паспорта). */
  readiness: ProjectReadinessSchema.optional(),
});
export type ProjectOverview = z.infer<typeof ProjectOverviewSchema>;
