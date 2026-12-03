import { z } from "zod";
import { CreateKbPageSchema, UpdateKbPageSchema } from "@sheberhana/shared";
import { PageRef, Pid, enc, p, rest } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: база знаний. */
export const tools: McpTool[] = [
  {
    name: "list_kb",
    title: "База знаний",
    description: "Дерево страниц базы знаний проекта (требования, решения, вопросы…).",
    input: Pid,
    call: (a) => ({ method: "GET", url: `${p(a)}/kb` }),
  },
  {
    name: "search_kb",
    title: "Поиск в базе знаний",
    description: "Поиск по страницам базы знаний проекта.",
    input: Pid.extend({ query: z.string().min(1) }),
    call: (a) => ({ method: "GET", url: `${p(a)}/kb/search?q=${enc(a.query)}` }),
  },
  {
    name: "get_kb_page",
    title: "Страница базы знаний",
    description: "Страница базы знаний с текстом и ссылками.",
    input: PageRef,
    call: (a) => ({ method: "GET", url: `${p(a)}/kb/pages/${a.page_id}` }),
  },
  {
    name: "create_kb_page",
    title: "Новая страница базы знаний",
    description: "Создать страницу базы знаний (markdown).",
    input: Pid.extend(CreateKbPageSchema.shape),
    call: (a) => ({ method: "POST", url: `${p(a)}/kb/pages`, body: rest(a, "project_id") }),
  },
  {
    name: "update_kb_page",
    title: "Изменить страницу базы знаний",
    description: "Изменить страницу базы знаний: передайте только меняемые поля.",
    input: PageRef.extend(UpdateKbPageSchema.shape),
    call: (a) => ({ method: "PATCH", url: `${p(a)}/kb/pages/${a.page_id}`, body: rest(a, "project_id", "page_id") }),
  },
];
