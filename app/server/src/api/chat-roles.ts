import type { FastifyInstance } from "fastify";
import { AddChatRoleSchema, CHAT_READ_ONLY_MESSAGE, ROLE_KEY_RE, SetRoleModelSchema, UpdateChatRoleSchema } from "@sheberhana/shared";
import type { Chat, ChatRole, RoleModel } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { getAuditMeta } from "../core/audit.ts";
import {
  addChatRole,
  getChatRole,
  listChatRoles,
  listRoleModels,
  removeChatRole,
  setChatRoleModel,
  setRoleModel,
} from "../db/chat-roles.ts";
import { getChat } from "../db/chats.ts";
import { getProject } from "../db/projects.ts";
import { DbError } from "../db/tx.ts";
import { parseBody } from "./errors.ts";
import { PHONE_ACTOR } from "./pair.ts";

// Роли чата (SPR-60): таблица «роль → модель» и роли, добавленные в чат проекта.
// Маршрутов нет в USER_ROUTES — только владелец, как у api/chats.ts. С телефона: таблица «роль → модель»
// закрыта проверкой actor в самом GET /api/role-models — в PHONE_READ_DENY (api/token.ts, защищённый файл) её нет,
// другой защиты чтения нет; роли чата читаются (нужны ленте), запись с телефона закрыта общим PHONE_WRITE_ALLOW.
// Изменение ролей чата — событие chat.changed (чат целиком); по нему api/chat-turns.ts обрывает ход убранной роли.

function posInt(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw)) {
    throw new BoardError("bad_request", `неверный ${what}: ${typeof raw === "string" ? raw : "ожидается число"}`);
  }
  return Number(raw);
}

function roleKey(raw: string): string {
  if (!ROLE_KEY_RE.test(raw)) throw new BoardError("not_found", `роль ${raw} не найдена`);
  return raw;
}

/** Ошибки слоя базы — в ошибки API: invalid → 400, not_found → 404, conflict → 409. */
function mapDb<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DbError) {
      if (err.code === "not_found") throw new BoardError("not_found", err.message);
      if (err.code === "invalid") throw new BoardError("bad_request", err.message);
      if (err.code === "conflict") throw new BoardError("conflict", err.message);
    }
    throw err;
  }
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus } = ctx;

  const chatOf = (rawPid: unknown, rawId: unknown): Chat => {
    const pid = posInt(rawPid, "id проекта");
    if (!getProject(db, pid)) throw new BoardError("not_found", `проект ${pid} не найден`);
    const id = posInt(rawId, "id чата");
    const chat = getChat(db, pid, id);
    if (!chat) throw new BoardError("not_found", `чат ${id} не найден`);
    return chat;
  };
  /** Чат, который можно менять: не в архиве, проект не отключён. */
  const writableChat = (rawPid: unknown, rawId: unknown): Chat => {
    const chat = chatOf(rawPid, rawId);
    if (getProject(db, chat.project_id)?.archived) throw new BoardError("conflict", `проект ${chat.project_id} отключён`);
    if (chat.read_only) throw new BoardError("conflict", CHAT_READ_ONLY_MESSAGE);
    if (chat.archived) throw new BoardError("conflict", `чат ${chat.id} в архиве`);
    return chat;
  };
  const changed = (chat: Chat): void => {
    bus.emit({ type: "chat.changed", project_id: chat.project_id, chat: getChat(db, chat.project_id, chat.id) ?? chat });
  };

  app.get("/api/role-models", async (req): Promise<RoleModel[]> => {
    if (getAuditMeta(req)?.actor === PHONE_ACTOR) throw new BoardError("forbidden", "с телефона недоступно");
    return listRoleModels(db);
  });

  app.put<{ Params: { key: string } }>("/api/role-models/:key", async (req): Promise<RoleModel> => {
    const key = roleKey(req.params.key);
    const body = parseBody(SetRoleModelSchema, req.body);
    return mapDb(() => setRoleModel(db, key, body.model));
  });

  type ChatParams = { Params: { pid: string; id: string } };
  type RoleParams = { Params: { pid: string; id: string; key: string } };

  app.get<ChatParams>("/api/projects/:pid/chats/:id/roles", async (req): Promise<ChatRole[]> => {
    return listChatRoles(db, chatOf(req.params.pid, req.params.id).id);
  });

  app.post<ChatParams>("/api/projects/:pid/chats/:id/roles", async (req, reply): Promise<ChatRole> => {
    const chat = writableChat(req.params.pid, req.params.id);
    const body = parseBody(AddChatRoleSchema, req.body);
    const role = mapDb(() => addChatRole(db, chat.id, body.role_key));
    changed(chat);
    reply.code(201);
    return role;
  });

  app.patch<RoleParams>("/api/projects/:pid/chats/:id/roles/:key", async (req): Promise<ChatRole> => {
    const chat = writableChat(req.params.pid, req.params.id);
    const key = roleKey(req.params.key);
    const body = parseBody(UpdateChatRoleSchema, req.body);
    if (!getChatRole(db, chat.id, key)) throw new BoardError("not_found", `роли ${key} нет в чате`);
    const role = mapDb(() => setChatRoleModel(db, chat.id, key, body.model));
    if (!role) throw new BoardError("not_found", `роли ${key} нет в чате`);
    changed(chat);
    return role;
  });

  app.delete<RoleParams>("/api/projects/:pid/chats/:id/roles/:key", async (req, reply) => {
    const chat = writableChat(req.params.pid, req.params.id);
    const key = roleKey(req.params.key);
    if (!removeChatRole(db, chat.id, key)) throw new BoardError("not_found", `роли ${key} нет в чате`);
    changed(chat);
    reply.code(204);
  });
}
