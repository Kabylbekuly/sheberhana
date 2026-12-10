import { MCP_MANAGE_ARGS } from "./levels.ts";

/**
 * Что может ключ хода чата (SPR-59-SERVER-CHAT_BRIDGE) — чистые правила, без базы. Ключ действует только в проекте
 * своего чата (это проверяет mcp/http.ts по project_id). Правило инструмента:
 * - deny — нельзя совсем (чужие проекты, исполнители, автоматизации, планы — только кнопкой «Создать план» в чате);
 * - run — модель делает сама (чтение своего проекта, черновик задачи);
 * - linked — сама, если задача своя (связана с чатом через chat_links: прямо, через план или родителя), иначе запрос
 *   владельцу: заметка в журнал, который читает исполнитель, — в чужую задачу только через карточку;
 * - own — сама, если задача своя И ещё черновик (draft); своя выпущенная (new/work/review/hold…) или чужая — запрос:
 *   после «Разрешить» на mark_ready модель не подменяет задание, которое возьмёт исполнитель;
 * - ask — только запросом владельцу: тратит деньги или решает за владельца (answer_task — любой задачи, и своей).
 * Инструмента нет в списке — deny. Поле check (команда оболочки) у любого инструмента — ask.
 */
export type ChatRule = "deny" | "run" | "linked" | "own" | "ask";

export const CHAT_TOOL_RULE: Record<string, ChatRule> = {
  // чтение своего проекта
  get_project: "run",
  list_tasks: "run",
  get_task: "run",
  list_plans: "run",
  get_plan: "run",
  list_kb: "run",
  search_kb: "run",
  get_kb_page: "run",
  // запись сама
  create_task: "run",
  add_note: "linked",
  update_task: "own",
  hold_task: "own",
  // запрос владельцу
  mark_ready: "ask",
  start_task: "ask",
  start_runners: "ask",
  // срок автоплея из чата не ставим: меняет только владелец или ключ manage (набор прав — в levels.ts)
  set_autoplay: "deny",
  stop_runners: "ask",
  approve_plan: "ask",
  discard_plan: "ask",
  return_task: "ask",
  archive_task: "ask",
  resume_task: "ask",
  answer_task: "ask",
  create_kb_page: "ask",
  update_kb_page: "ask",
  // настройки проекта — только поля из CHAT_ONLY_FIELDS, запросом владельцу (помощник на «Настройках»)
  update_project: "ask",
  // нельзя совсем
  list_projects: "deny",
  create_project: "deny",
  list_runners: "deny",
  list_automations: "deny",
  create_automation: "deny",
  attention: "deny",
  look_around: "deny",
  quick_task: "deny",
  create_plan: "deny",
};

/**
 * Поля, которые модель чата меняет сама (allowlist) у инструментов записи с полями задачи. Любое другое поле —
 * check, engine, model, max_turns, scope у update_task, parent_id — расширяет права исполнителя или решает за
 * владельца, поэтому поднимает вызов до ask. Новое поле схемы без строки здесь тоже уходит в ask.
 * У create_task scope свободен: черновик в очередь попадёт только через mark_ready (ask).
 */
export const CHAT_FREE_FIELDS: Record<string, readonly string[]> = {
  create_task: ["project_id", "id", "title", "priority", "draft", "scope", "depends_on", "complexity", "estimate_min", "body"],
  update_task: ["project_id", "task_id", "title", "priority", "depends_on", "complexity", "estimate_min", "body"],
};

/**
 * Поля, кроме которых инструмент из чата не трогает совсем (иначе deny, а не ask): у update_project — то, что владелец
 * пишет на «Настройках» словами (описание, цель, стек, правила, ссылки, зоны конфликтов, команды проверки). Папка,
 * ветка, слияние, автоплей, исполнители, бюджет, модели и прочее, что решает за владельца, из чата не меняются даже
 * с его «Разрешить»: одна кнопка не должна поменять то, что он не читал. Новое поле схемы без строки здесь — deny.
 */
export const CHAT_ONLY_FIELDS: Record<string, readonly string[]> = {
  update_project: ["project_id", "description", "goal", "stack", "rules", "links", "conflict_zones", "check", "check_fast"],
};

/**
 * Правило linked/own по задаче: linked — сама, если задача связана с чатом; own — сама, только если связана и в статусе
 * draft (status — undefined, если задачи нет). Остальные правила не меняются. Явное разрешение: всё прочее — ask.
 */
export function taskRule(rule: ChatRule, task: { linked: boolean; status: string | undefined }): ChatRule {
  if (rule === "linked") return task.linked ? "run" : "ask";
  if (rule === "own") return task.linked && task.status === "draft" ? "run" : "ask";
  return rule;
}

/**
 * Правило вызова: правило инструмента; поле вне CHAT_ONLY_FIELDS — deny; поле вне CHAT_FREE_FIELDS или check
 * у любого инструмента поднимает run/linked/own до ask.
 */
export function chatRule(name: string, args: unknown): ChatRule {
  const base = CHAT_TOOL_RULE[name] ?? "deny";
  if (base === "deny") return base;
  const a = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const set = Object.keys(a).filter((f) => a[f] !== undefined);
  const only = CHAT_ONLY_FIELDS[name];
  if (only && set.some((f) => !only.includes(f))) return "deny";
  if (base === "ask") return base;
  if (set.includes("check") || (MCP_MANAGE_ARGS[name] ?? []).some((f) => set.includes(f))) return "ask";
  const free = CHAT_FREE_FIELDS[name];
  return free && set.some((f) => !free.includes(f)) ? "ask" : base;
}

/** Аргументы вызова ключом чата: create_task — всегда черновик; add_note — подпись «mcp», а не из аргументов модели. */
export function chatArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === "create_task") return { ...args, draft: true };
  if (name === "add_note") {
    const { who: _who, ...rest } = args;
    return rest;
  }
  return args;
}

/** Проект вызова: project_id из аргументов (у инструментов без проекта — undefined). */
export function callProject(args: unknown): number | undefined {
  const pid = typeof args === "object" && args !== null ? (args as Record<string, unknown>).project_id : undefined;
  return typeof pid === "number" ? pid : undefined;
}

export const chatProjectOnly = (pid: number) => `ключ чата действует только в проекте №${pid}`;
