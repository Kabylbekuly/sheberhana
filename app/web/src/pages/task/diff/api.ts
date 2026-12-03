import { TaskDiffSchema, TaskSchema } from "@sheberhana/shared";
import type { ReturnTask, Task, TaskDiff } from "@sheberhana/shared";
import { request } from "../../../api.ts";

/** Ключ запроса диффа; начинается не с `qk.task`, поэтому панель сбрасывает его сама по событиям. */
export const diffKey = (pid: number, id: string) => ["diff", pid, id] as const;

export const getTaskDiff = (pid: number, id: string): Promise<TaskDiff> =>
  request(TaskDiffSchema, "GET", `/api/projects/${pid}/tasks/${encodeURIComponent(id)}/diff`);

/** «Вернуть с замечанием»: готовая, но не влитая задача уходит исполнителю с общим текстом и замечаниями к строкам. */
export const returnTask = (pid: number, id: string, body: ReturnTask): Promise<Task> =>
  request(TaskSchema, "POST", `/api/projects/${pid}/tasks/${encodeURIComponent(id)}/return`, body);
