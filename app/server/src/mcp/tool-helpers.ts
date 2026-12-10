import { z } from "zod";
import type { ZodType } from "zod";

// Общее для файлов mcp/tools/*.ts. Лежит вне папки tools/, чтобы сборщик tools.ts не принял его за группу
// и чтобы файлы групп не импортировали tools.ts (цикл при синхронной загрузке папки).

/** Вызов REST API сервиса, в который превращается инструмент MCP. */
export interface ApiCall {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  body?: unknown;
}

export interface McpTool {
  name: string;
  title: string;
  description: string;
  input: ZodType;
  call: (args: any) => ApiCall;
  /** Сжать ответ API для модели; нет — ответ целиком. */
  shape?: (body: unknown) => unknown;
}

export const Pid = z.object({ project_id: z.number().int().describe("Номер проекта (list_projects)") });
export const TaskRef = Pid.extend({ task_id: z.string().describe("ID задачи, например SPR-3-SERVER-ADD_LOGIN") });
export const PlanRef = Pid.extend({ plan_id: z.number().int().describe("Номер плана") });
export const PageRef = Pid.extend({ page_id: z.number().int().describe("Номер страницы базы знаний") });

export const enc = encodeURIComponent;
export const p = (a: { project_id: number }) => `/api/projects/${a.project_id}`;
export const t = (a: { project_id: number; task_id: string }) => `${p(a)}/tasks/${enc(a.task_id)}`;

/** Убирает служебные поля проекта/задачи из аргументов — остаётся тело запроса. */
export function rest<T extends object>(a: T, ...keys: string[]): Partial<T> {
  const out = { ...a } as Record<string, unknown>;
  for (const k of keys) delete out[k];
  return out as Partial<T>;
}

export const TASK_ID_HELP =
  "ID задачи: SPR-<номер спринта>-<ОБЛАСТЬ>-<ИМЯ>, только латиница в верхнем регистре, цифры и _ " +
  "(например SPR-4-SERVER-ADD_LOGIN). Область (SERVER, WEB, CORE…) выбирает роль исполнителя. " +
  "Номер спринта возьмите из list_tasks (обычно текущий наибольший).";

export function compactTask(x: any): unknown {
  return {
    id: x.id,
    title: x.title,
    status: x.status,
    priority: x.priority,
    area: x.area,
    depends_on: x.depends_on,
    ...(x.parent_id ? { parent_id: x.parent_id } : {}),
    ...(x.merged ? { merged: x.merged } : {}),
  };
}
