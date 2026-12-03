import { z } from "zod";
import { TaskStatusSchema } from "./task.ts";

// Дерево файлов проекта со слоями (SPR-40-SERVER-TREE): размер, строки,
// текущая работа по scope, история слияний задач и зоны проекта.

/** Предел числа файлов в ответе GET /api/projects/:pid/tree. */
export const TREE_MAX_FILES = 20_000;

/** Максимальный размер файла в байтах для подсчёта числа строк (1 МБ). */
export const TREE_LINE_COUNT_MAX_BYTES = 1024 * 1024;

/** Особая зона проекта, в которую попадает файл. */
export const TreeZoneSchema = z.enum(["conflict_zone", "append_only"]);
export type TreeZone = z.infer<typeof TreeZoneSchema>;

/** Компактная ссылка на задачу в слое `now` дерева. */
export const TreeNowTaskSchema = z.object({
  id: z.string().min(1),
  status: TaskStatusSchema,
  owner: z.string().optional(),
});
export type TreeNowTask = z.infer<typeof TreeNowTaskSchema>;

/** Кто сейчас держит файл и какие новые задачи планируют его трогать. */
export const TreeFileNowSchema = z.object({
  /** Задачи в work, review и невлитые done, чей scope покрывает файл. */
  active: z.array(TreeNowTaskSchema),
  /** Новые задачи (status = new) с пересекающимся scope. */
  new: z.array(TreeNowTaskSchema),
});
export type TreeFileNow = z.infer<typeof TreeFileNowSchema>;

/** Сводка по истории изменений файла влитыми задачами на основной ветке. */
export const TreeFileHistorySchema = z.object({
  /** Сколько влитых задач меняли файл. */
  count: z.number().int().min(0),
  /** Дата последнего коммита слияния задачи (ISO 8601); не было — null. */
  last: z.string().nullable(),
});
export type TreeFileHistory = z.infer<typeof TreeFileHistorySchema>;

/** Один файл в плоском ответе GET /api/projects/:pid/tree. */
export const TreeFileSchema = z.object({
  path: z.string().min(1),
  size: z.number().int().min(0),
  /** Число строк для текстовых файлов до 1 МБ; двоичные, > 1 МБ и симлинки — null. */
  lines: z.number().int().min(0).nullable(),
  now: TreeFileNowSchema,
  history: TreeFileHistorySchema,
  zones: z.array(TreeZoneSchema),
});
export type TreeFile = z.infer<typeof TreeFileSchema>;

/** Ответ GET /api/projects/:pid/tree: плоский список файлов без вложенных объектов папок. */
export const ProjectTreeSchema = z.object({
  branch: z.string(),
  sha: z.string(),
  truncated: z.boolean(),
  total: z.number().int().min(0),
  files: z.array(TreeFileSchema),
});
export type ProjectTree = z.infer<typeof ProjectTreeSchema>;

/** Задача в слое `now` карточки файла (GET /api/projects/:pid/tree/file). */
export const TreeFileTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  status: TaskStatusSchema,
  owner: z.string().optional(),
});
export type TreeFileTask = z.infer<typeof TreeFileTaskSchema>;

/** Влитая задача из истории файла (GET /api/projects/:pid/tree/file). */
export const TreeFileHistoryTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  merged_at: z.string(),
  /** Статус задачи из базы; null — если задачи нет в базе. */
  status: TaskStatusSchema.nullable(),
});
export type TreeFileHistoryTask = z.infer<typeof TreeFileHistoryTaskSchema>;

/** Ответ GET /api/projects/:pid/tree/file?path=… */
export const TreeFileDetailSchema = z.object({
  path: z.string().min(1),
  exists: z.boolean(),
  size: z.number().int().min(0).nullable(),
  lines: z.number().int().min(0).nullable(),
  zones: z.array(TreeZoneSchema),
  now: z.object({
    active: z.array(TreeFileTaskSchema),
    new: z.array(TreeFileTaskSchema),
  }),
  history: z.array(TreeFileHistoryTaskSchema),
});
export type TreeFileDetail = z.infer<typeof TreeFileDetailSchema>;
