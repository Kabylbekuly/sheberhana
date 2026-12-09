import { z } from "zod";
import { LensKeySchema } from "./task.ts";

// Правая панель задачи (как правая панель Orca): всё, чтобы принять работу агента, на одном экране —
// что мешает кнопкам решения, проверки, CI по PR, дерево рабочей копии и просмотр файла (api/task-panel.ts).

/** Наибольший размер файла, который панель показывает целиком; больше — начало и `truncated`. */
export const TASK_FILE_VIEW_MAX = 256 * 1024;
/** Наибольшее число записей одной папки в дереве; больше — `truncated`. */
export const TASK_TREE_DIR_MAX = 2000;

/** Что мешает кнопке решения; `null` — можно нажимать. */
const Blocker = z.string().nullable();

export const TaskPanelBlockersSchema = z.object({
  merge: Blocker,
  pr: Blocker,
  return: Blocker,
  hold: Blocker,
});
export type TaskPanelBlockers = z.infer<typeof TaskPanelBlockersSchema>;

/**
 * Проверка из поля check при закрытии: passed — прошла; failed — не прошла (закрытие отклонялось, последняя
 * попытка); forced — закрыта без проверки (FORCE); trusted — задача на доверии, check не запускался; none — поля
 * check нет или задача ещё не закрывалась.
 */
export const DoneCheckStateSchema = z.enum(["passed", "failed", "forced", "trusted", "none"]);
export type DoneCheckState = z.infer<typeof DoneCheckStateSchema>;

/** Проверка другим агентом: pending — ждёт или идёт; approved/rejected — решение; unverified — ушла без проверки. */
export const VerifyStateSchema = z.enum(["off", "pending", "approved", "rejected", "unverified"]);
export type VerifyState = z.infer<typeof VerifyStateSchema>;

export const TaskPanelChecksSchema = z.object({
  /** Ни одной галочки строгости: задача на доверии. */
  trusted: z.boolean(),
  done_check: z.object({
    state: DoneCheckStateSchema,
    /** Запись журнала, по которой решено (итог закрытия или причина отказа). */
    text: z.string().optional(),
    at: z.string().optional(),
  }),
  lenses: z.object({
    pending: z.boolean(),
    rounds: z.array(
      z.object({ lenses: z.array(LensKeySchema), findings: z.number().int().min(0), head: z.string(), created: z.string() }),
    ),
  }),
  verify: z.object({
    state: VerifyStateSchema,
    who: z.string().optional(),
    text: z.string().optional(),
    at: z.string().optional(),
  }),
});
export type TaskPanelChecks = z.infer<typeof TaskPanelChecksSchema>;

export const TaskPanelSchema = z.object({
  /** У репозитория проекта remote origin на GitHub. */
  github: z.boolean(),
  merge_mode: z.enum(["local", "pr"]),
  /** Ветка task/<ID> есть. */
  branch: z.boolean(),
  /** Рабочая копия задачи есть (дерево «Файлы» читается из неё, иначе из ветки). */
  worktree: z.boolean(),
  /** Идёт живая сессия агента. */
  live: z.boolean(),
  /** Ветка конфликтует с основной; `null` — не проверялось (ветки нет, задача влита или git не смог). */
  conflict: z.boolean().nullable(),
  blockers: TaskPanelBlockersSchema,
  checks: TaskPanelChecksSchema,
});
export type TaskPanel = z.infer<typeof TaskPanelSchema>;

/** Проверка CI по PR на GitHub. */
export const CiStateSchema = z.enum(["success", "failure", "pending", "neutral"]);
export type CiState = z.infer<typeof CiStateSchema>;

export const TaskCiSchema = z.object({
  /** PR задачи; нет — `null` (тогда и проверок нет). */
  pr: z
    .object({
      number: z.number().int().positive(),
      url: z.string(),
      /** OPEN, MERGED, CLOSED — как отдаёт gh. */
      state: z.string(),
      mergeable: z.string(),
    })
    .nullable(),
  checks: z.array(z.object({ name: z.string(), state: CiStateSchema, url: z.string().optional() })),
  /** gh недоступен или упал: панель показывает причину вместо проверок. */
  error: z.string().optional(),
});
export type TaskCi = z.infer<typeof TaskCiSchema>;

export const TaskTreeEntrySchema = z.object({
  name: z.string(),
  /** Путь от корня рабочей копии, через `/`. */
  path: z.string(),
  kind: z.enum(["dir", "file"]),
});
export type TaskTreeEntry = z.infer<typeof TaskTreeEntrySchema>;

/** Одна папка дерева «Файлы»: source — откуда читали (рабочая копия или ветка); none — ни того, ни другого. */
export const TaskTreeSchema = z.object({
  source: z.enum(["worktree", "branch", "none"]),
  dir: z.string(),
  entries: z.array(TaskTreeEntrySchema),
  truncated: z.boolean(),
});
export type TaskTree = z.infer<typeof TaskTreeSchema>;

export const TaskFileViewSchema = z.object({
  path: z.string(),
  size: z.number().int().min(0),
  /** Двоичный файл: содержимое не отдаётся. */
  binary: z.boolean(),
  content: z.string(),
  /** Показано только начало: файл больше TASK_FILE_VIEW_MAX. */
  truncated: z.boolean(),
});
export type TaskFileView = z.infer<typeof TaskFileViewSchema>;
