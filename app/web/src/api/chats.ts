import {
  ChatCritiqueStateSchema,
  ChatRoleSchema,
  ChatLinkSchema,
  ChatLinksViewSchema,
  ChatMessagePageSchema,
  ChatMessageSchema,
  ChatSchema,
  ChatSettingsSchema,
  ChatTurnStateSchema,
  ChatViewSchema,
  McpRequestSchema,
} from "@sheberhana/shared";
import type {
  Chat,
  ChatCritiqueState,
  ChatRole,
  ChatLink,
  ChatLinksView,
  ChatMessage,
  ChatMessagePage,
  ChatSelection,
  ChatSettings,
  ChatTurnState,
  ChatView,
  CreateChat,
  McpRequest,
  UpdateChat,
} from "@sheberhana/shared";
import { P, list, request, requestEmpty } from "./client.ts";

// --- чат проекта (SPR-58): разговор владельца с основной моделью проекта

/** Список чатов проекта; `archived` — только архивные (без него — только не архивные). */
export const listChats = (pid: number, archived = false): Promise<ChatView[]> =>
  request(list(ChatViewSchema), "GET", `${P(pid)}/chats${archived ? "?archived=1" : ""}`);

export const createChat = (pid: number, body: CreateChat): Promise<Chat> =>
  request(ChatSchema, "POST", `${P(pid)}/chats`, body);

export const getChat = (pid: number, id: number): Promise<ChatView> =>
  request(ChatViewSchema, "GET", `${P(pid)}/chats/${id}`);

export const updateChat = (pid: number, id: number, body: UpdateChat): Promise<Chat> =>
  request(ChatSchema, "PATCH", `${P(pid)}/chats/${id}`, body);

/** Страница ленты; `before` — id, с которого брать более старые сообщения (`next_before` прошлой страницы). */
export const listChatMessages = (pid: number, id: number, before?: number): Promise<ChatMessagePage> =>
  request(ChatMessagePageSchema, "GET", `${P(pid)}/chats/${id}/messages${before !== undefined ? `?before=${before}` : ""}`);

/** Сообщение владельца; ответ модели приходит событиями chat.message / chat.step. */
export const postChatMessage = (pid: number, id: number, text: string): Promise<ChatMessage> =>
  request(ChatMessageSchema, "POST", `${P(pid)}/chats/${id}/messages`, { text });

export const stopChatTurn = (pid: number, id: number): Promise<ChatTurnState> =>
  request(ChatTurnStateSchema, "POST", `${P(pid)}/chats/${id}/stop`);

export const getChatTurn = (pid: number, id: number): Promise<ChatTurnState> =>
  request(ChatTurnStateSchema, "GET", `${P(pid)}/chats/${id}/turn`);

/** Основная модель проекта: `agent_id` — заданная владельцем (null — не задана), `main_agent_id` — кто ответит. */
export const getChatSettings = (pid: number): Promise<ChatSettings> =>
  request(ChatSettingsSchema, "GET", `${P(pid)}/chat-settings`);

export const updateChatSettings = (pid: number, agentId: number | null): Promise<ChatSettings> =>
  request(ChatSettingsSchema, "PUT", `${P(pid)}/chat-settings`, { agent_id: agentId });

// --- чат и доска (SPR-59): карточки задач, планов, подтверждений и вопросов в ленте

/** Живое состояние карточек чата одним запросом: связи (задачи и планы) и подтверждения действий модели. */
export const getChatLinks = (pid: number, id: number): Promise<ChatLinksView> =>
  request(ChatLinksViewSchema, "GET", `${P(pid)}/chats/${id}/links`);

/** Выделенные сообщения → задача (черновик пишет модель) или план. */
export const postChatSelection = (pid: number, id: number, body: ChatSelection): Promise<ChatLink> =>
  request(ChatLinkSchema, "POST", `${P(pid)}/chats/${id}/selection`, body);

/** «Разрешить» в карточке подтверждения: все ждущие запросы ключа по порядку; ответ — решённые запросы. */
export const approveChatConfirm = (pid: number, id: number, keyId: number): Promise<McpRequest[]> =>
  request(list(McpRequestSchema), "POST", `${P(pid)}/chats/${id}/confirms/${keyId}/approve`);

/** «Отклонить» в карточке подтверждения. */
export const rejectChatConfirm = (pid: number, id: number, keyId: number): Promise<McpRequest[]> =>
  request(list(McpRequestSchema), "POST", `${P(pid)}/chats/${id}/confirms/${keyId}/reject`);

// --- роли чата и критика ролей (SPR-60): до CHAT_ROLES_MAX ролей, у каждой своя модель Claude

/** Роли, добавленные в чат, с моделью, на которой каждая отвечает. */
export const listChatRoles = (pid: number, id: number): Promise<ChatRole[]> =>
  request(list(ChatRoleSchema), "GET", `${P(pid)}/chats/${id}/roles`);

/** Добавить роль справочника в чат; 409 — ролей уже CHAT_ROLES_MAX или роль уже в чате. */
export const addChatRole = (pid: number, id: number, roleKey: string): Promise<ChatRole> =>
  request(ChatRoleSchema, "POST", `${P(pid)}/chats/${id}/roles`, { role_key: roleKey });

/** Модель роли в этом чате; `null` — вернуть модель из таблицы «роль → модель». */
export const updateChatRole = (pid: number, id: number, roleKey: string, model: string | null): Promise<ChatRole> =>
  request(ChatRoleSchema, "PATCH", `${P(pid)}/chats/${id}/roles/${encodeURIComponent(roleKey)}`, { model });

/** Убрать роль из чата; сервис отвечает 204 без тела. */
export const removeChatRole = (pid: number, id: number, roleKey: string): Promise<void> =>
  requestEmpty("DELETE", `${P(pid)}/chats/${id}/roles/${encodeURIComponent(roleKey)}`);

/** «Критика ролей»: без `roles` — все роли чата; ответы ролей придут событиями chat.message. */
export const startCritique = (pid: number, id: number, roles?: readonly string[]): Promise<ChatCritiqueState> =>
  request(ChatCritiqueStateSchema, "POST", `${P(pid)}/chats/${id}/critique`, roles ? { roles: [...roles] } : {});

/** Какие роли чата сейчас отвечают. */
export const getCritique = (pid: number, id: number): Promise<ChatCritiqueState> =>
  request(ChatCritiqueStateSchema, "GET", `${P(pid)}/chats/${id}/critique`);

export const chatsKeys = {
  /** Списки чатов проекта; сброс по префиксу `["chats", pid, "list"]` задевает оба варианта `archived`. */
  chatList: (pid: number, archived = false) => ["chats", pid, "list", archived] as const,
  chat: (pid: number, id: number) => ["chats", pid, "chat", id] as const,
  chatMessages: (pid: number, id: number) => ["chats", pid, "messages", id] as const,
  chatTurn: (pid: number, id: number) => ["chats", pid, "turn", id] as const,
  chatSettings: (pid: number) => ["chats", pid, "settings"] as const,
  /** Вид карточек чата; сброс по префиксу `["chats", pid, "links"]` задевает все чаты проекта. */
  chatLinks: (pid: number, id: number) => ["chats", pid, "links", id] as const,
  /** Роли чата (SPR-60); сбрасываются событием chat.changed этого чата. */
  chatRoles: (pid: number, id: number) => ["chats", pid, "roles", id] as const,
  /** Идущие ходы ролей; кладётся целиком из события chat.critique. */
  chatCritique: (pid: number, id: number) => ["chats", pid, "critique", id] as const,
};
