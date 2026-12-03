import { z } from "zod";
import { StartRunnersSchema } from "@sheberhana/shared";
import { Pid, p, rest } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: исполнители и «что требует внимания». */
export const tools: McpTool[] = [
  {
    name: "start_runners",
    title: "Запустить исполнителей",
    description: "Запустить исполнителей (ИИ-агентов), которые берут задачи из очереди по приоритету. Обычно 1–2.",
    input: Pid.extend(StartRunnersSchema.shape),
    call: (a) => ({ method: "POST", url: `${p(a)}/runners`, body: rest(a, "project_id") }),
  },
  {
    name: "list_runners",
    title: "Исполнители",
    description: "Все исполнители: кто жив, какую задачу делает.",
    input: z.object({}),
    call: () => ({ method: "GET", url: "/api/runners" }),
  },
  {
    name: "stop_runners",
    title: "Остановить исполнителей",
    description: "Остановить исполнителей проекта.",
    input: Pid,
    call: (a) => ({ method: "POST", url: `${p(a)}/runners/stop` }),
  },
  {
    name: "attention",
    title: "Что требует внимания",
    description:
      "Что ждёт владельца: вопросы агентов (question — одна строка, options — варианты для answer_task, details — пояснение, " +
      "blocks — сколько задач ждут эту), планы на утверждение, паузы, сбои исполнителей (stalled: engine, model, changed_files), приёмка.",
    input: z.object({ project_id: z.number().int().optional() }),
    call: (a) => ({ method: "GET", url: `/api/dashboard/attention${a.project_id ? `?project=${a.project_id}` : ""}` }),
  },
];
