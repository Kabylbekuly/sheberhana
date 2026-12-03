import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { McpRequestSchema } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { getChat } from "../db/chats.ts";
import { getMcpKeyBinding } from "../db/mcp-keys.ts";
import { getProject } from "../db/projects.ts";
import { decideChatKey } from "../mcp/approve.ts";

// Карточка подтверждения в чате (SPR-59-SERVER-CHAT_BRIDGE): «Разрешить» и «Отклонить» решают все ждущие запросы
// ключа хода этого чата по порядку id. Механизм тот же, что у «Ждёт меня» (mcp/approve.ts, таблица mcp_requests):
// решение в одном месте снимает запрос в другом. Ключ может быть уже отозван — подтверждение от него не зависит.
// Доступ: только владелец. С телефона закрыто намеренно (белый список записи телефона в token.ts этих путей не содержит),
// людям со входом — тоже (маршрута нет в auth/permissions.ts).

function posInt(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw)) {
    throw new BoardError("not_found", `${what} не найден: ${typeof raw === "string" ? raw : "ожидается число"}`);
  }
  return Number(raw);
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, token } = ctx;
  const deps = { db, token, app: ctx.mcpApp ?? app, bus };

  type P = { Params: { pid: string; id: string; keyId: string } };
  const target = (params: P["Params"]) => {
    const pid = posInt(params.pid, "проект");
    if (!getProject(db, pid)) throw new BoardError("not_found", `проект ${pid} не найден`);
    const chatId = posInt(params.id, "чат");
    if (!getChat(db, pid, chatId)) throw new BoardError("not_found", `чат ${chatId} не найден`);
    const keyId = posInt(params.keyId, "ключ");
    const bound = getMcpKeyBinding(db, keyId)?.chat;
    if (!bound || bound.chat_id !== chatId || bound.project_id !== pid) {
      throw new BoardError("not_found", `ключ ${keyId} не из чата ${chatId}`);
    }
    return { chatId, keyId };
  };

  const out = z.array(McpRequestSchema);

  app.post<P>("/api/projects/:pid/chats/:id/confirms/:keyId/approve", async (req) => {
    const { chatId, keyId } = target(req.params);
    return out.parse(await decideChatKey(deps, chatId, keyId, "approved"));
  });

  app.post<P>("/api/projects/:pid/chats/:id/confirms/:keyId/reject", async (req) => {
    const { chatId, keyId } = target(req.params);
    return out.parse(await decideChatKey(deps, chatId, keyId, "rejected"));
  });
}
