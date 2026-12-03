import {
  ArchiveResultSchema,
  CheckResultSchema,
  CreateTaskSchema,
  ProjectMemberSchema,
  StartTaskResultSchema,
  TaskDetailWithRunStepSchema,
  TaskSchema,
  TaskWithRunStepSchema,
} from "@sheberhana/shared";
import type {
  AnswerTask,
  ArchiveResult,
  CheckResult,
  EngineInfo,
  ProjectMember,
  StartTaskResult,
  Task,
  TaskDetailWithRunStep,
  TaskStatus,
  TaskWithRunStep,
  UpdateTask,
} from "@sheberhana/shared";
import { ME, P, T, list, request } from "./client.ts";
import { listEngines } from "./engines.ts";

// --- задачи

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateTaskInput = (typeof CreateTaskSchema)["_zod"]["input"];

// Списки и карточка задачи несут необязательный `last_step` — последний шаг живого запуска (в базе его нет).
export function listTasks(pid: number, status?: TaskStatus[]): Promise<TaskWithRunStep[]> {
  const q = status && status.length ? `?status=${status.join(",")}` : "";
  return request(list(TaskWithRunStepSchema), "GET", `${P(pid)}/tasks${q}`);
}
/** Подзадачи одной задачи: `?parent=<id>`. */
export function listSubtasks(pid: number, parent: string): Promise<TaskWithRunStep[]> {
  return request(list(TaskWithRunStepSchema), "GET", `${P(pid)}/tasks?parent=${encodeURIComponent(parent)}`);
}
/** Задачи всех включённых проектов одним запросом; `project` — только эти проекты. */
export function listAllTasks(opts: { status?: TaskStatus[]; project?: number[] } = {}): Promise<TaskWithRunStep[]> {
  const parts: string[] = [];
  if (opts.status && opts.status.length) parts.push(`status=${opts.status.join(",")}`);
  if (opts.project && opts.project.length) parts.push(`project=${opts.project.join(",")}`);
  return request(list(TaskWithRunStepSchema), "GET", `/api/tasks${parts.length ? `?${parts.join("&")}` : ""}`);
}
export const getTask = (pid: number, id: string): Promise<TaskDetailWithRunStep> =>
  request(TaskDetailWithRunStepSchema, "GET", T(pid, id));
export const createTask = (pid: number, body: CreateTaskInput): Promise<Task> =>
  request(TaskSchema, "POST", `${P(pid)}/tasks`, body);
export const updateTask = (pid: number, id: string, body: UpdateTask): Promise<Task> =>
  request(TaskSchema, "PATCH", T(pid, id), body);
/** Снять черновик: список id или все черновики (`"all"`). */
export const readyTasks = (pid: number, ids: string[] | "all"): Promise<Task[]> =>
  request(list(TaskSchema), "POST", `${P(pid)}/tasks/ready`, ids === "all" ? { all: true } : { ids });
/** Запустить исполнителя, который возьмёт именно эту задачу; нельзя — 409 с причиной (см. `pages/task/start.tsx`). */
export const startTask = (pid: number, id: string): Promise<StartTaskResult> =>
  request(StartTaskResultSchema, "POST", `${T(pid, id)}/start`, {});
export const takeTask = (pid: number, id: string, agent: string = ME, force?: boolean): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/take`, force === undefined ? { agent } : { agent, force });
export const noteTask = (pid: number, id: string, text: string, who: string = ME): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/note`, { who, text });
export const holdTask = (pid: number, id: string, reason: string): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/hold`, { reason });
export const resumeTask = (pid: number, id: string): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/resume`, {});
/** Ответ на вопрос паузы: `option` — номер варианта с 1, `text` — свой ответ; сервис пишет заметку и снимает с паузы. */
export const answerTask = (pid: number, id: string, body: AnswerTask): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/answer`, body);
/** Другой установленный движок для повтора после сбоя; `null` — других нет. */
export function otherEngine(engines: EngineInfo[], current: string | null | undefined): string | null {
  return engines.find((e) => e.installed && e.name !== current && e.name !== "fake")?.name ?? null;
}
/** Сбой исполнителя: сменить движок задачи на другой установленный и снять с паузы. Возвращает выбранный движок. */
export async function retryOnOtherEngine(pid: number, id: string, current: string | null | undefined): Promise<string> {
  const next = otherEngine(await listEngines(), current);
  if (!next) throw new Error(`Других установленных движков нет${current ? ` — кроме ${current}` : ""}`);
  await updateTask(pid, id, { engine: next });
  await resumeTask(pid, id);
  return next;
}
/**
 * Лимит движка: перенести задачу на выбранный движок и сразу запустить исполнителя.
 * Модель задачи сбрасывается — новый движок берёт модель по правилам маршрутизации или свою по умолчанию.
 * Движок меняется в любом случае; если запуск отклонён, задача ждёт в «Новых» уже на новом движке —
 * тогда возвращается `{ runner: null, startError }`.
 */
export async function moveToEngine(
  pid: number,
  id: string,
  engine: string,
): Promise<{ runner: string | null; startError: unknown }> {
  await updateTask(pid, id, { engine, model: "" });
  try {
    return { runner: (await startTask(pid, id)).runner, startError: null };
  } catch (e) {
    return { runner: null, startError: e };
  }
}
/** Закрыть без выполнения (дубль, устарела): из `draft`, `new`, `hold`; причина обязательна. */
export const archiveTask = (pid: number, id: string, reason: string): Promise<ArchiveResult> =>
  request(ArchiveResultSchema, "POST", `${T(pid, id)}/archive`, { reason });
export const releaseTask = (pid: number, id: string, reason?: string): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/release`, reason === undefined ? {} : { reason });
export const doneTask = (pid: number, id: string, force?: boolean): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/done`, force === undefined ? {} : { force });
export const checkTask = (pid: number, id: string): Promise<CheckResult> =>
  request(CheckResultSchema, "POST", `${T(pid, id)}/check`, {});
export const approveTask = (pid: number, id: string, text?: string, agent: string = ME): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/approve`, text === undefined ? { agent } : { agent, text });
export const rejectTask = (pid: number, id: string, text: string, agent: string = ME): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/reject`, { agent, text });

// --- задачи для человека (SPR-46-SERVER-HUMAN_TASKS): взять, «Готово» с комментарием, вернуть, назначить

/** Взять задачу для человека себе: new → work. */
export const takeHumanTask = (pid: number, id: string): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/take-human`, {});
/** «Готово»: work → done без слияния и проверки; комментарий — что сделано (обязателен). */
export const doneHumanTask = (pid: number, id: string, comment: string): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/done-human`, { comment });
/** «Вернуть»: work → new, назначение остаётся. */
export const releaseHumanTask = (pid: number, id: string, reason?: string): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/release-human`, reason === undefined ? {} : { reason });
/** Назначить человеку (`null` — снять назначение); задача становится задачей для человека. */
export const assignTask = (pid: number, id: string, userId: number | null): Promise<Task> =>
  request(TaskSchema, "POST", `${T(pid, id)}/assign`, { user_id: userId });
/**
 * Участники проекта — кому можно назначить задачу (`GET /api/projects/:pid/members`, только владелец).
 * Назначать можно участнику (owner/member), не наблюдателю и не отключённому.
 */
export const listAssignees = (pid: number): Promise<ProjectMember[]> =>
  request(list(ProjectMemberSchema), "GET", `${P(pid)}/members`);
export const canAssign = (m: ProjectMember): boolean => !m.disabled && m.role !== "viewer";

export const tasksKeys = {
  /** Участники проекта для назначения задач людям. */
  assignees: (pid: number) => ["assignees", pid] as const,
  tasks: (pid: number) => ["tasks", pid] as const,
  allTasks: () => ["tasks", "all"] as const,
  /** Подзадачи: ключ под `qk.tasks(pid)`, поэтому общая перезагрузка задач проекта обновляет и их. */
  subtasks: (pid: number, parent: string) => ["tasks", pid, "parent", parent] as const,
  task: (pid: number, id: string) => ["task", pid, id] as const,
};
