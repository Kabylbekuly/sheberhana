import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  CHAT_DEFAULT_TITLE,
  CHAT_PAGE_MAX,
  CHAT_READ_ONLY_MESSAGE,
  CreateChatSchema,
  PostChatMessageSchema,
  UpdateChatSchema,
  UpdateChatSettingsSchema,
  parseRoleMentions,
} from "@sheberhana/shared";
import type { Chat, ChatMessage, ChatMessagePage, ChatSettings, ChatView } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { getAgent } from "../db/agents.ts";
import { blankChatIds, findBlankChat } from "../db/chat-drafts.ts";
import { chatStages } from "../db/chat-links.ts";
import { listChatRoles } from "../db/chat-roles.ts";
import {
  addChatMessage,
  chatsSpentUsd,
  createChat,
  getChat,
  getChatSettings,
  listChatMessages,
  listChats,
  resolveMainAgent,
  setChatSettings,
  updateChat,
} from "../db/chats.ts";
import { getProject } from "../db/projects.ts";
import { DbError, withTx } from "../db/tx.ts";
import { getAuditMeta } from "../core/audit.ts";
import { parseBody } from "./errors.ts";
import { PHONE_ACTOR } from "./pair.ts";

// Чат проекта (SPR-58): чаты, лента и сообщения владельца, основная модель проекта.
// Маршрутов нет в USER_ROUTES — их видит только владелец (токен, кука сайта, телефон); автор сообщения — всегда owner.
// Ход модели здесь не запускается: на chat.message подпишется очередь ходов.

const TITLE_FROM_TEXT_MAX = 60;
const NO_MAIN_AGENT = "нет основной модели: задайте её в настройках проекта или заведите агента lead";

/** Первые `max` единиц UTF-16 без разорванной суррогатной пары (эмодзи на границе не становится битым символом). */
function cut(text: string, max: number): string {
  const out = text.slice(0, max);
  return out.length < text.length && /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

function posInt(raw: unknown, what: string): number {
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw)) {
    throw new BoardError("bad_request", `неверный ${what}: ${typeof raw === "string" ? raw : "ожидается число"}`);
  }
  return Number(raw);
}

/** Ошибки слоя базы — в ошибки API: invalid → 400, not_found → заданный код. */
function mapDb<T>(fn: () => T, notFound: "not_found" | "bad_request" = "not_found"): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DbError) {
      if (err.code === "not_found") throw new BoardError(notFound, err.message);
      if (err.code === "invalid") throw new BoardError("bad_request", err.message);
    }
    throw err;
  }
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus } = ctx;

  const project = (raw: unknown) => {
    const pid = posInt(raw, "id проекта");
    const p = getProject(db, pid);
    if (!p) throw new BoardError("not_found", `проект ${pid} не найден`);
    return p;
  };
  const chatOf = (pid: number, raw: unknown): Chat => {
    const id = posInt(raw, "id чата");
    const chat = getChat(db, pid, id);
    if (!chat) throw new BoardError("not_found", `чат ${id} не найден`);
    return chat;
  };

  app.get<{ Params: { pid: string }; Querystring: { archived?: unknown; source?: unknown } }>("/api/projects/:pid/chats", async (req) => {
    const p = project(req.params.pid);
    const raw = req.query.archived;
    if (raw !== undefined && raw !== "0" && raw !== "1") {
      throw new BoardError("bad_request", "archived: ожидается 0 или 1");
    }
    const source = req.query.source;
    if (source !== undefined && (typeof source !== "string" || !/^idea:[1-9]\d{0,14}$/.test(source))) {
      throw new BoardError("bad_request", "source: ожидается idea:<id>");
    }
    // пустой чат (черновик после «Новый чат») в списке не показываем, пока владелец не напишет
    const blank = blankChatIds(db, p.id);
    // по источнику ищут перенесённую идею для перенаправления: архивный чат тоже находится, если archived не задан
    const archived = raw === "1" ? "only" : raw === "0" ? false : source !== undefined;
    return chatViews(
      db,
      listChats(db, p.id, { archived, ...(source !== undefined ? { source } : {}) }).filter((c) => !blank.has(c.id)),
      req,
    );
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/chats", async (req, reply) => {
    const p = project(req.params.pid);
    const body = parseBody(CreateChatSchema, req.body ?? {});
    if (p.archived) throw new BoardError("conflict", `проект ${p.id} отключён`);
    let agentId = body.agent_id;
    if (agentId === undefined) {
      const main = resolveMainAgent(db, p.id);
      if (!main) throw new BoardError("conflict", NO_MAIN_AGENT);
      agentId = main.id;
    }
    // «Новый чат» без названия и агента открывает уже заведённый пустой чат, а не плодит новые
    const blank = body.title === undefined && body.agent_id === undefined ? findBlankChat(db, p.id) : undefined;
    if (blank) {
      if (blank.agent_id === agentId) return chatView(db, blank, req);
      const moved = mapDb(() => updateChat(db, p.id, blank.id, { agent_id: agentId }), "bad_request") ?? blank;
      bus.emit({ type: "chat.changed", project_id: p.id, chat: moved });
      return chatView(db, moved, req);
    }
    const chat = mapDb(
      () => createChat(db, { project_id: p.id, agent_id: agentId, ...(body.title !== undefined ? { title: body.title } : {}) }),
      "bad_request",
    );
    bus.emit({ type: "chat.changed", project_id: p.id, chat });
    reply.code(201);
    return chatView(db, chat, req);
  });

  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id", async (req) => {
    const p = project(req.params.pid);
    return chatView(db, chatOf(p.id, req.params.id), req);
  });

  app.patch<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id", async (req) => {
    const p = project(req.params.pid);
    const before = chatOf(p.id, req.params.id);
    const patch = parseBody(UpdateChatSchema, req.body);
    const changesAgent = patch.agent_id !== undefined && patch.agent_id !== before.agent_id;
    const oldName = changesAgent ? agentTitle(db, before) : "";
    // смена модели и системная заметка о ней — одной транзакцией: без заметки смены нет
    const { after, note } = mapDb(
      () =>
        withTx(db, () => {
          const after = updateChat(db, p.id, before.id, {
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
            ...(patch.agent_id !== undefined ? { agent_id: patch.agent_id } : {}),
          });
          let note: ChatMessage | undefined;
          if (after && changesAgent) {
            note = addChatMessage(db, {
              chat_id: after.id,
              author: "system",
              kind: "system",
              text: `Модель: ${oldName} → ${agentTitle(db, after)}. Новая сессия: модель прочитает историю чата файлом`,
            });
          }
          return { after, note };
        }),
      "bad_request",
    );
    if (!after) throw new BoardError("not_found", `чат ${before.id} не найден`);
    const fresh = getChat(db, p.id, after.id) ?? after;
    bus.emit({ type: "chat.changed", project_id: p.id, chat: fresh });
    if (note) bus.emit({ type: "chat.message", project_id: p.id, chat_id: fresh.id, message: note });
    return chatView(db, fresh, req);
  });

  app.get<{ Params: { pid: string; id: string }; Querystring: { before?: unknown; limit?: unknown } }>(
    "/api/projects/:pid/chats/:id/messages",
    async (req): Promise<ChatMessagePage> => {
      const p = project(req.params.pid);
      const chat = chatOf(p.id, req.params.id);
      const { before, limit } = req.query;
      const lim = limit === undefined ? undefined : posInt(limit, "limit");
      if (lim !== undefined && lim > CHAT_PAGE_MAX) {
        throw new BoardError("bad_request", `limit не больше ${CHAT_PAGE_MAX}`);
      }
      return mapDb(() =>
        listChatMessages(db, chat.id, {
          ...(before !== undefined ? { before: posInt(before, "before") } : {}),
          ...(lim !== undefined ? { limit: lim } : {}),
        }),
      );
    },
  );

  app.post<{ Params: { pid: string; id: string } }>("/api/projects/:pid/chats/:id/messages", async (req, reply) => {
    const p = project(req.params.pid);
    const chat = chatOf(p.id, req.params.id);
    const body = parseBody(PostChatMessageSchema, req.body);
    if (p.archived) throw new BoardError("conflict", `проект ${p.id} отключён`);
    if (chat.read_only) throw new BoardError("conflict", CHAT_READ_ONLY_MESSAGE);
    if (chat.archived) throw new BoardError("conflict", `чат ${chat.id} в архиве`);
    const isFirst = listChatMessages(db, chat.id, { limit: 1 }).items.length === 0;
    // @роль этого чата — сообщение ролям: role_key = первая названная роль, основная модель его не берёт (SPR-60);
    // @ кого-то, кого нет в чате, — обычный текст
    const roles = listChatRoles(db, chat.id).map((r) => ({ key: r.role_key, title: r.title }));
    const roleKey = parseRoleMentions(body.text, roles)[0] ?? null;
    const message = mapDb(() =>
      addChatMessage(db, { chat_id: chat.id, author: "owner", kind: "message", role_key: roleKey, text: body.text }),
    );
    let current = getChat(db, p.id, chat.id) ?? chat;
    if (isFirst && current.title === CHAT_DEFAULT_TITLE) {
      const title = cut((body.text.split("\n")[0] ?? "").trim(), TITLE_FROM_TEXT_MAX).trim();
      if (title !== "") current = updateChat(db, p.id, chat.id, { title }) ?? current;
    }
    bus.emit({ type: "chat.changed", project_id: p.id, chat: current });
    bus.emit({ type: "chat.message", project_id: p.id, chat_id: chat.id, message });
    reply.code(201);
    return message;
  });

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/chat-settings", async (req): Promise<ChatSettings> => {
    return getChatSettings(db, project(req.params.pid).id);
  });

  app.put<{ Params: { pid: string } }>("/api/projects/:pid/chat-settings", async (req): Promise<ChatSettings> => {
    const p = project(req.params.pid);
    const body = parseBody(UpdateChatSettingsSchema, req.body);
    return mapDb(() => setChatSettings(db, p.id, body.agent_id), "bad_request");
  });
}

/** Имя модели чата для сообщения о смене: агент чата, иначе основная модель проекта. */
function agentTitle(db: DatabaseSync, chat: Chat): string {
  const agent = chat.agent_id !== null ? getAgent(db, chat.agent_id) : resolveMainAgent(db, chat.project_id);
  return agent ? agent.name : "основная модель";
}

/**
 * Чат с агентом и расходом. GET-маршруты чата открыты телефону (нет в PHONE_READ_DENY), а данные агентов и движков
 * ему закрыты (/api/agents, /api/engines): с телефона движок и модель — null, как hideMachine у /waiting. req обязателен:
 * ответы POST и PATCH чата маскируются так же, как GET. Запрос владельца по общему токену меток журнала не несёт —
 * у него маски нет (метку телефона ставит api/app.ts, пользователя — auth/guard.ts).
 */
function chatView(db: DatabaseSync, chat: Chat, req: FastifyRequest): ChatView {
  return chatViews(db, [chat], req)[0]!;
}

/** Виды чатов одного проекта: расход и этап считаются по всем чатам сразу, без запроса на каждый чат. */
function chatViews(db: DatabaseSync, chats: Chat[], req: FastifyRequest): ChatView[] {
  if (chats.length === 0) return [];
  const projectId = chats[0]!.project_id;
  const ids = chats.map((c) => c.id);
  const stages = chatStages(db, projectId, ids);
  const spent = chatsSpentUsd(db, ids);
  const machine = getAuditMeta(req)?.actor !== PHONE_ACTOR;
  const main = resolveMainAgent(db, projectId);
  return chats.map((chat) => {
    const agent = chat.agent_id !== null ? getAgent(db, chat.agent_id) : main;
    const st = stages.get(chat.id)!;
    const own = spent.get(chat.id) ?? 0;
    return {
      ...chat,
      agent_name: agent ? agent.name : null,
      engine: agent && machine ? agent.engine : null,
      model: machine ? (agent?.model ?? null) : null,
      spent_usd: own,
      stage: st.stage,
      merged: st.merged,
      total: st.total,
      spent_total_usd: Math.round((own + st.tasks_cost_usd) * 1_000_000) / 1_000_000,
    };
  });
}
