import { z } from "zod";
import {
  ArchiveSchema,
  CreateTaskSchema,
  HoldSchema,
  QUESTION_OPTIONS_MAX,
  TaskStatusSchema,
  UpdateTaskSchema,
} from "@sheberhana/shared";
import { Pid, TASK_ID_HELP, TaskRef, compactTask, p, rest, t } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: задачи. */
export const tools: McpTool[] = [
  {
    name: "list_tasks",
    title: "Задачи",
    description:
      "Задачи проекта (кратко: id, название, статус, приоритет, область, зависимости). " +
      "Статусы: draft — черновик, new — в очереди, work — в работе, review — на проверке, hold — пауза, done — готово, old — закрыта без выполнения.",
    input: Pid.extend({
      status: z.array(TaskStatusSchema).optional().describe("Только эти статусы"),
      parent_id: z.string().optional().describe("Только подзадачи этой задачи"),
    }),
    call: (a) => {
      const q = new URLSearchParams();
      if (a.status?.length) q.set("status", a.status.join(","));
      if (a.parent_id) q.set("parent", a.parent_id);
      const qs = q.toString();
      return { method: "GET", url: `${p(a)}/tasks${qs ? "?" + qs : ""}` };
    },
    shape: (b) => (b as any[]).map(compactTask),
  },
  {
    name: "get_task",
    title: "Задача",
    description: "Задача целиком в виде markdown: поля, текст (цель, критерии, итог), журнал событий, подзадачи.",
    input: TaskRef,
    call: (a) => ({ method: "GET", url: `${t(a)}/file` }),
  },
  {
    name: "create_task",
    title: "Новая задача",
    description:
      "Создать задачу в проекте. " +
      TASK_ID_HELP +
      " scope — пути и маски файлов, которые исполнителю можно менять (без scope исполнитель задачу не возьмёт). " +
      "body — markdown с разделами «## Цель» и «## Критерии готовности» (пункты «- [ ] …»). " +
      "Область TEXT (тексты, посты, описания) или MARKETING (план, анализ, рассылки) — документная задача: " +
      "scope — один файл docs/<имя>.md, check не задаётся (пустой), строгие тесты не включаются. " +
      "draft: true — черновик, в очередь попадёт после mark_ready. " +
      "Без галочек строгости задача на доверии (done — только коммит и чистое дерево, без линз и тестов при слиянии); " +
      "strict_tests — проверка check при done и тесты при слиянии, strict_security — линза security и строгая песочница, " +
      "verify_agent — проверка другим агентом (по умолчанию true при complexity hard).",
    input: Pid.extend(CreateTaskSchema.shape).extend({ id: z.string().describe(TASK_ID_HELP) }),
    call: (a) => ({ method: "POST", url: `${p(a)}/tasks`, body: rest(a, "project_id") }),
    shape: compactTask,
  },
  {
    name: "update_task",
    title: "Изменить задачу",
    description: "Изменить поля задачи (название, приоритет, scope, зависимости, текст…): передайте только меняемые поля.",
    input: TaskRef.extend(UpdateTaskSchema.shape),
    call: (a) => ({ method: "PATCH", url: t(a), body: rest(a, "project_id", "task_id") }),
    shape: compactTask,
  },
  {
    name: "mark_ready",
    title: "В очередь",
    description: "Перевести черновики (draft) в очередь (new), чтобы исполнители могли их взять.",
    input: Pid.extend({ task_ids: z.array(z.string()).min(1) }),
    call: (a) => ({ method: "POST", url: `${p(a)}/tasks/ready`, body: { ids: a.task_ids } }),
    shape: (b) => (b as any[]).map(compactTask),
  },
  {
    name: "add_note",
    title: "Заметка к задаче",
    description: "Добавить заметку в журнал задачи — её увидит исполнитель и владелец.",
    input: TaskRef.extend({
      text: z.string().min(1),
      who: z.string().optional().describe("Подпись автора, по умолчанию «mcp»"),
    }),
    call: (a) => ({ method: "POST", url: `${t(a)}/note`, body: { who: a.who ?? "mcp", text: a.text } }),
    shape: compactTask,
  },
  {
    name: "hold_task",
    title: "На паузу",
    description: "Поставить задачу на паузу с причиной.",
    input: TaskRef.extend(HoldSchema.shape),
    call: (a) => ({ method: "POST", url: `${t(a)}/hold`, body: { reason: a.reason } }),
    shape: compactTask,
  },
  {
    name: "resume_task",
    title: "Снять с паузы",
    description: "Снять задачу с паузы (hold) — она вернётся в очередь.",
    input: TaskRef,
    call: (a) => ({ method: "POST", url: `${t(a)}/resume` }),
    shape: compactTask,
  },
  {
    name: "answer_task",
    title: "Ответить на вопрос",
    description:
      "Ответить на вопрос агента по задаче на паузе: option — номер варианта из attention (с 1), text — свой ответ " +
      "или пояснение к варианту. Ответ пишется в журнал заметкой «владелец: …», задача снимается с паузы.",
    input: TaskRef.extend({
      option: z.number().int().min(1).max(QUESTION_OPTIONS_MAX).optional().describe("Номер варианта ответа, с 1"),
      text: z.string().optional().describe("Свой ответ или пояснение к варианту"),
    }),
    call: (a) => ({ method: "POST", url: `${t(a)}/answer`, body: rest(a, "project_id", "task_id") }),
    shape: compactTask,
  },
  {
    name: "archive_task",
    title: "Закрыть без выполнения",
    description: "Закрыть задачу без выполнения (статус old) с причиной; её ветка и чистая рабочая копия убираются.",
    input: TaskRef.extend(ArchiveSchema.shape),
    call: (a) => ({ method: "POST", url: `${t(a)}/archive`, body: { reason: a.reason } }),
    shape: compactTask,
  },
  {
    name: "start_task",
    title: "Запустить задачу",
    description: "Запустить исполнителя, который возьмёт именно эту задачу. Черновик будет выпущен в очередь и запущен (отдельно mark_ready не нужен). Если нельзя (зависимость, занятый scope, предел исполнителей) — вернётся причина, а выпущенная задача останется в очереди.",
    input: TaskRef,
    call: (a) => ({ method: "POST", url: `${t(a)}/start`, body: { release: true } }),
  },
  {
    name: "return_task",
    title: "Вернуть с замечанием",
    description: "Вернуть закрытую, но ещё не влитую задачу исполнителю с замечанием.",
    input: TaskRef.extend({ text: z.string().min(1).describe("Что исправить") }),
    call: (a) => ({ method: "POST", url: `${t(a)}/return`, body: { text: a.text } }),
    shape: compactTask,
  },
];
