import { CreatePlanSchema, QuickTaskSchema } from "@sheberhana/shared";
import { Pid, PlanRef, p, rest } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: планы. */
export const tools: McpTool[] = [
  {
    name: "quick_task",
    title: "Быстрая задача через техлида",
    description:
      "Описать задачу парой строк своими словами: техлид (ИИ) сам напишет задачу с подзадачами и scope. " +
      "Результат — план; утвердите его approve_plan, чтобы задачи попали в очередь.",
    input: Pid.extend(QuickTaskSchema.shape),
    call: (a) => ({ method: "POST", url: `${p(a)}/plans/quick-task`, body: rest(a, "project_id") }),
  },
  {
    name: "create_plan",
    title: "Новый план",
    description: "Запустить планирование большой цели: техлид разобьёт её на задачи. Утверждение — approve_plan.",
    input: Pid.extend(CreatePlanSchema.shape),
    call: (a) => ({ method: "POST", url: `${p(a)}/plans`, body: rest(a, "project_id") }),
  },
  {
    name: "list_plans",
    title: "Планы",
    description: "Планы проекта и их статусы.",
    input: Pid,
    call: (a) => ({ method: "GET", url: `${p(a)}/plans` }),
  },
  {
    name: "get_plan",
    title: "План",
    description: "План целиком: статус, задачи, которые предложил техлид.",
    input: PlanRef,
    call: (a) => ({ method: "GET", url: `${p(a)}/plans/${a.plan_id}` }),
  },
  {
    name: "approve_plan",
    title: "Утвердить план",
    description: "Утвердить готовый план: его задачи попадут в очередь.",
    input: PlanRef,
    call: (a) => ({ method: "POST", url: `${p(a)}/plans/${a.plan_id}/approve` }),
  },
  {
    name: "discard_plan",
    title: "Отклонить план",
    description: "Отклонить план: предложенные задачи не создаются.",
    input: PlanRef,
    call: (a) => ({ method: "POST", url: `${p(a)}/plans/${a.plan_id}/discard` }),
  },
];
