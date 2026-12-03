import { z } from "zod";
import { LensFindingSchema, TaskIdSchema } from "./task.ts";

const Lines = z.number().int().min(0);

export const DiffFileSchema = z.object({
  path: z.string(),
  old_path: z.string().optional(),
  status: z.enum(["added", "modified", "deleted", "renamed", "other"]),
  // null у двоичных файлов (у git diff --numstat там "-")
  added: Lines.nullable(),
  removed: Lines.nullable(),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;

export const TaskDiffSchema = z.object({
  id: TaskIdSchema,
  // worktree — есть рабочая копия (изменения ветки плюс незакоммиченные);
  // branch — есть только ветка; merged — ветки нет, задача влита (дифф коммита слияния);
  // none — ни ветки, ни слияния (files: [], patch: "")
  source: z.enum(["worktree", "branch", "merged", "none"]),
  // с чем сравнивали: имя ветки или короткий sha
  base: z.string(),
  head: z.string(),
  files: z.array(DiffFileSchema),
  patch: z.string(),
  // патч обрезан по размеру
  truncated: z.boolean(),
  /** Находки линз последнего раунда; нет поля — линзы задачу не смотрели. */
  findings: z.array(LensFindingSchema).optional(),
});
export type TaskDiff = z.infer<typeof TaskDiffSchema>;
