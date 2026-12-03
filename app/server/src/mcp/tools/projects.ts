import { z } from "zod";
import { CreateProjectSchema, UpdateProjectSchema } from "@sheberhana/shared";
import { Pid, p, rest } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: проекты. */
export const tools: McpTool[] = [
  {
    name: "list_projects",
    title: "Проекты",
    description: "Список проектов sheberhana (id, имя, путь к репозиторию, счётчики задач по статусам, живые исполнители).",
    input: z.object({ archived: z.boolean().optional().describe("Показать и отключённые проекты") }),
    call: (a) => ({ method: "GET", url: `/api/projects/overview${a.archived ? "?archived=1" : ""}` }),
    shape: (b) =>
      (b as any[]).map((x) => ({
        id: x.id,
        name: x.name,
        path: x.path,
        description: x.description,
        counts: x.counts,
        runners: x.runners,
        ...(x.archived ? { archived: true } : {}),
      })),
  },
  {
    name: "get_project",
    title: "Проект",
    description: "Настройки и паспорт проекта: проверка (check), правила, цель, роли областей, max_runners.",
    input: Pid,
    call: (a) => ({ method: "GET", url: p(a) }),
  },
  {
    name: "create_project",
    title: "Новый проект",
    description:
      "Подключить git-репозиторий как проект. path — абсолютный путь к корню репозитория на этом компьютере. " +
      "check — команда полной проверки (например «npm test»), её гоняют перед закрытием и слиянием задач.",
    input: CreateProjectSchema,
    call: (a) => ({ method: "POST", url: "/api/projects", body: a }),
  },
  {
    name: "update_project",
    title: "Изменить проект",
    description: "Изменить настройки проекта: передайте только меняемые поля.",
    input: Pid.extend(UpdateProjectSchema.shape),
    call: (a) => ({ method: "PATCH", url: p(a), body: rest(a, "project_id") }),
  },
];
