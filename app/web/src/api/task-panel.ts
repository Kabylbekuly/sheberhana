import { MergeResultSchema, TaskCiSchema, TaskFileViewSchema, TaskPanelSchema, TaskTreeSchema } from "@sheberhana/shared";
import type { MergeResult, TaskCi, TaskFileView, TaskPanel, TaskTree } from "@sheberhana/shared";
import { T, request } from "./client.ts";

// Правая панель задачи (сервис: api/task-panel.ts): что мешает кнопкам решения, проверки, CI по PR,
// дерево рабочей копии и просмотр файла, «Создать PR».

export const taskPanelKeys = {
  taskPanel: (pid: number, id: string) => ["task-panel", pid, id] as const,
  taskCi: (pid: number, id: string) => ["task-ci", pid, id] as const,
  taskTree: (pid: number, id: string, dir: string) => ["task-tree", pid, id, dir] as const,
  taskFile: (pid: number, id: string, path: string) => ["task-file", pid, id, path] as const,
};

export const getTaskPanel = (pid: number, id: string): Promise<TaskPanel> => request(TaskPanelSchema, "GET", `${T(pid, id)}/panel`);

export const getTaskCi = (pid: number, id: string): Promise<TaskCi> => request(TaskCiSchema, "GET", `${T(pid, id)}/ci`);

export const getTaskTree = (pid: number, id: string, dir: string): Promise<TaskTree> =>
  request(TaskTreeSchema, "GET", `${T(pid, id)}/tree${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`);

export const getTaskFile = (pid: number, id: string, path: string): Promise<TaskFileView> =>
  request(TaskFileViewSchema, "GET", `${T(pid, id)}/tree/file?path=${encodeURIComponent(path)}`);

/** «Создать PR»: ветка уходит на GitHub и открывается PR — через очередь слияния проекта, без слияния. */
export const createTaskPr = (pid: number, id: string): Promise<MergeResult> => request(MergeResultSchema, "POST", `${T(pid, id)}/pr`, {});
