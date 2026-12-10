import type { McpLevel } from "@sheberhana/shared";

/**
 * Уровень прав каждого инструмента MCP — единственный список. Новый инструмент без строки здесь
 * считается manage (самый строгий), а тест mcp-permissions сверяет, что строка есть у каждого.
 */
export const MCP_TOOL_LEVEL: Record<string, McpLevel> = {
  // чтение
  list_projects: "read",
  get_project: "read",
  list_tasks: "read",
  get_task: "read",
  list_plans: "read",
  get_plan: "read",
  list_runners: "read",
  attention: "read",
  look_around: "read",
  list_kb: "read",
  search_kb: "read",
  get_kb_page: "read",
  // запись: задачи, заметки, ответы, база знаний, черновики планов
  create_task: "write",
  update_task: "write",
  add_note: "write",
  hold_task: "write",
  resume_task: "write",
  answer_task: "write",
  quick_task: "write",
  create_plan: "write",
  create_kb_page: "write",
  update_kb_page: "write",
  // управление: решения владельца, исполнители, архив, проекты
  approve_plan: "manage",
  discard_plan: "manage",
  start_runners: "manage",
  stop_runners: "manage",
  start_task: "manage",
  return_task: "manage",
  archive_task: "manage",
  mark_ready: "manage",
  create_project: "manage",
  update_project: "manage",
  set_autoplay: "manage",
  // автоматизации: список — чтение; новое правило само запускает роли и заводит задачи — управление
  list_automations: "read",
  create_automation: "manage",
};

export function toolLevel(name: string): McpLevel {
  return MCP_TOOL_LEVEL[name] ?? "manage";
}

/**
 * Поля аргументов, с которыми инструмент поднимается до manage: `check` задачи сервис выполняет
 * через bash -c (проверка перед закрытием и слиянием), то есть это произвольная команда оболочки.
 */
export const MCP_MANAGE_ARGS: Record<string, readonly string[]> = {
  create_task: ["check"],
  update_task: ["check"],
};

/** Уровень конкретного вызова: уровень инструмента или manage, если переданы опасные поля. */
export function callLevel(name: string, args: unknown): McpLevel {
  const base = toolLevel(name);
  const fields = MCP_MANAGE_ARGS[name];
  if (!fields || typeof args !== "object" || args === null) return base;
  const a = args as Record<string, unknown>;
  return fields.some((f) => a[f] !== undefined) ? "manage" : base;
}
