import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { McpRequest } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { cardsChanged } from "../chats/cards.ts";
import { decideMcpRequest, finishMcpRequest, getMcpRequest, listChatRequests, mcpRequestChat } from "../db/mcp-keys.ts";
import { linkChatTask, runTool } from "./http.ts";
import { MCP_TOOLS } from "./tools.ts";

/**
 * Решение владельца по запросу MCP — один механизм для «Ждёт меня» (POST /api/mcp-requests/:id/…) и карточки
 * подтверждения в чате (api/chat-confirm.ts). Ключ запроса не нужен: «Разрешить» работает и после отзыва ключа хода.
 * Действие выполняется через mcpApp — в журнале оно от внешнего ИИ (actor mcp), а не от владельца.
 */
export interface ApproveDeps {
  db: DatabaseSync;
  token: string;
  /** Приложение для inject (обычно mcpApp из audit). */
  app: FastifyInstance;
  bus: EventBus;
}

function pending(db: DatabaseSync, id: number): McpRequest {
  const r = getMcpRequest(db, id);
  if (!r) throw new BoardError("not_found", `Запрос MCP ${id} не найден`);
  if (r.status !== "pending") throw new BoardError("conflict", `Запрос MCP ${id} уже решён: ${r.status}`);
  return r;
}

/**
 * Выполняет уже решённый «approved» запрос и пишет итог; запрос из чата — связь задачи и chat.cards.
 * Не бросает. failed — только если не удалось само действие (ошибка инструмента или бросок выполнения).
 * Сбой шагов после успешного действия (чтение чата, связь, запись итога) не делает его failed:
 * повтор «Разрешить» дал бы conflict, а действие уже выполнено.
 */
async function execute(deps: ApproveDeps, r: McpRequest): Promise<McpRequest> {
  const { db, bus } = deps;
  // Чат запроса читается до выполнения и в своём try: его сбой не должен задним числом валить выполненное действие.
  let chat: ReturnType<typeof mcpRequestChat> = null;
  let chatErr: unknown = null;
  try {
    chat = mcpRequestChat(db, r.id);
  } catch (err) {
    chatErr = err;
  }
  let ok = false;
  let text: string;
  try {
    const tool = MCP_TOOLS.find((t) => t.name === r.tool);
    const parsed = tool?.input.safeParse(r.args);
    if (!tool || !parsed?.success) {
      text = tool ? "аргументы запроса больше не подходят инструменту" : `инструмента ${r.tool} больше нет`;
    } else {
      const res = await runTool(deps.app, deps.token, tool, parsed.data);
      ok = !res.isError;
      text = res.content.map((c) => c.text).join("\n");
    }
  } catch (err) {
    ok = false;
    text = `Ошибка: ${String(err)}`;
  }
  if (ok && r.tool === "create_task" && typeof r.args.id === "string" && (chat || chatErr)) {
    try {
      if (!chat) throw chatErr;
      linkChatTask(db, bus, { ...chat, task_id: r.args.id });
    } catch (err) {
      text += `\nЗадача создана, но не связана с чатом: ${String(err)}`;
    }
  }
  try {
    finishMcpRequest(db, r.id, ok ? "approved" : "failed", text);
  } catch {
    // База не приняла итог: запрос остаётся approved без результата (не pending) — это видно в «Ждёт меня».
  }
  // Итог уже записан: сбой шины или чтения не превращает выполненное действие в ошибку «Разрешить».
  if (chat) notifyCards(bus, chat);
  return reread(db, r);
}

/** Запрос после решения; сбой чтения — прежняя запись (решение уже в базе, ошибкой оно не становится). */
function reread(db: DatabaseSync, r: McpRequest): McpRequest {
  try {
    return getMcpRequest(db, r.id) ?? r;
  } catch {
    return r;
  }
}

/** chat.cards для чата запроса после отказа; сбой чтения чата или шины решение не отменяет. */
function notifyRequestChat(deps: ApproveDeps, id: number): void {
  let chat: ReturnType<typeof mcpRequestChat> = null;
  try {
    chat = mcpRequestChat(deps.db, id);
  } catch {
    return;
  }
  if (chat) notifyCards(deps.bus, chat);
}

/** chat.cards после решения; сбой шины не мешает решению — карточка обновится при следующем событии чата. */
function notifyCards(bus: EventBus, chat: { project_id: number; chat_id: number }): void {
  try {
    cardsChanged(bus, chat.project_id, chat.chat_id);
  } catch {
    /* решение уже записано; подписчик шины упал — не ошибка решения */
  }
}

/** «Разрешить» один запрос: нет — not_found, уже решён — conflict. */
export async function approveMcpRequest(deps: ApproveDeps, id: number): Promise<McpRequest> {
  const r = pending(deps.db, id);
  if (!decideMcpRequest(deps.db, id, "approved")) throw new BoardError("conflict", `Запрос MCP ${id} уже решён`);
  return execute(deps, r);
}

/** «Отклонить» один запрос: действие не выполняется. */
export function rejectMcpRequest(deps: ApproveDeps, id: number): McpRequest {
  const r = pending(deps.db, id);
  if (!decideMcpRequest(deps.db, id, "rejected")) throw new BoardError("conflict", `Запрос MCP ${id} уже решён`);
  notifyRequestChat(deps, id);
  return reread(deps.db, r);
}

/**
 * Решение по всем ждущим запросам ключа хода чата по порядку id. Запрос, решённый тем временем в «Ждёт меня»,
 * пропускается. Ждущих нет — conflict (повторное нажатие).
 */
export async function decideChatKey(
  deps: ApproveDeps,
  chatId: number,
  keyId: number,
  decision: "approved" | "rejected",
): Promise<McpRequest[]> {
  const waiting = listChatRequests(deps.db, chatId, keyId).filter((r) => r.status === "pending");
  if (waiting.length === 0) throw new BoardError("conflict", "запросы этого хода уже решены");
  const out: McpRequest[] = [];
  for (const r of waiting) {
    if (!decideMcpRequest(deps.db, r.id, decision)) continue;
    out.push(decision === "approved" ? await execute(deps, r) : reread(deps.db, r));
  }
  if (decision === "rejected") notifyRequestChat(deps, waiting[0]!.id);
  return out;
}
