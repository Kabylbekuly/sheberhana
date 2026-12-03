import { AutomationThenSchema, AutomationWhenSchema } from "@sheberhana/shared";
import { z } from "zod";
import { Pid, p } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: автоматизации «когда → то». */
export const tools: McpTool[] = [
  {
    name: "list_automations",
    title: "Автоматизации проекта",
    description: "Правила «когда → то» проекта: условие, действие, включено ли, последний запуск, счётчик и итог.",
    input: Pid,
    call: (a) => ({ method: "GET", url: `${p(a)}/automations` }),
  },
  {
    name: "create_automation",
    title: "Новая автоматизация",
    description:
      "Завести правило «когда → то». Допустимы только четыре пары: " +
      "task.status (задача перешла в статус, фильтр area) → start_role (запустить worker или reviewer на эту задачу); " +
      "task.merged (задача task_id влита) → ready_task (черновик task_id в new); " +
      "task.returned (задача вернулась times-й раз, по умолчанию 2) → lead_split (техлид предлагает разрезать или дописать контекст, план на утверждение); " +
      "cron (expr из 5 полей: минуты, часы, день, месяц, день недели; *, числа, списки, */n) → create_task (задача по шаблону: title, body, scope, area, name; по умолчанию черновиком, сразу в new — draft: false). " +
      "Одно правило на одну задачу — не чаще раза в 5 минут; 20 срабатываний за час выключают правило.",
    input: Pid.extend({
      when: AutomationWhenSchema,
      then: AutomationThenSchema,
      enabled: z.boolean().optional().describe("По умолчанию — включено"),
    }),
    call: (a) => ({
      method: "POST",
      url: `${p(a)}/automations`,
      body: { when: a.when, then: a.then, ...(a.enabled !== undefined ? { enabled: a.enabled } : {}) },
    }),
  },
];
