import type { DatabaseSync } from "node:sqlite";
import {
  CHAT_DEFAULT_TITLE,
  CHAT_PAGE_MAX,
  CHAT_TEXT_MAX,
  CHAT_TITLE_MAX,
  ChatMessagePageSchema,
  ChatMessageSchema,
  ChatSchema,
  ChatSettingsSchema,
  CreateChatSchema,
  DateTimeSecSchema,
  UpdateChatSchema,
} from "@sheberhana/shared";
import type {
  Agent,
  Chat,
  ChatAuthor,
  ChatMessage,
  ChatMessageKind,
  ChatMessagePage,
  ChatSettings,
} from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getAgent, listActiveAgents } from "./agents.ts";
import { DbError, withTx } from "./tx.ts";

// Слой базы нового чата проекта (таблицы chats, chat_messages, project_chat_settings;
// миграция 20261205-spr-58-server-chat_schema). Значения проверяются схемами @sheberhana/shared
// до записи; ссылки на проект, агента и запуск сверяются в коде; наружу уходит DbError.

type Row = Record<string, unknown>;
type Param = string | number | null;

const POSITIVE_INT = ChatSchema.shape.id;
const TITLE_SCHEMA = CreateChatSchema.shape.title.unwrap();
const DEFAULT_PAGE_LIMIT = 50;
const MAX_ROLE_KEY = 100;
const MAX_MODEL_NAME = 200;

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function checkTime(time: string): string {
  if (!DateTimeSecSchema.safeParse(time).success) {
    throw new DbError("invalid", `время не в формате YYYY-MM-DD HH:MM:SS: ${String(time)}`);
  }
  return time;
}

function checkId(value: unknown, what: string): number {
  const res = POSITIVE_INT.safeParse(value);
  if (!res.success) throw new DbError("invalid", `неверный ${what}: ${String(value)}`);
  return res.data;
}

function checkNonNegInt(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DbError("invalid", `неверный ${what}: ${String(value)}`);
  }
  return value;
}

function checkTitle(raw: string): string {
  const res = TITLE_SCHEMA.safeParse(raw);
  if (!res.success) {
    throw new DbError("invalid", `название чата — непустая строка до ${CHAT_TITLE_MAX} символов`);
  }
  return res.data;
}

function checkProject(db: DatabaseSync, projectId: number): void {
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
    throw new DbError("not_found", `проект ${projectId} не найден`);
  }
}

function checkActiveAgent(db: DatabaseSync, agentId: number): Agent {
  const agent = getAgent(db, agentId);
  if (!agent) throw new DbError("not_found", `агент ${agentId} не найден`);
  if (agent.archived_at !== undefined) throw new DbError("invalid", `агент ${agentId} в архиве`);
  return agent;
}

function toChat(row: Row): Chat {
  return ChatSchema.parse({
    id: Number(row.id),
    project_id: Number(row.project_id),
    title: String(row.title),
    agent_id: numOrNull(row.agent_id),
    archived: row.archived_at !== null && row.archived_at !== undefined,
    ...(row.source !== null && row.source !== undefined ? { source: String(row.source) } : {}),
    ...(Number(row.read_only) === 1 ? { read_only: true } : {}),
    created: String(row.created),
    updated: String(row.updated),
  });
}

function toMessage(row: Row): ChatMessage {
  return ChatMessageSchema.parse({
    id: Number(row.id),
    chat_id: Number(row.chat_id),
    author: String(row.author),
    role_key: strOrNull(row.role_key),
    model: strOrNull(row.model),
    kind: String(row.kind),
    text: String(row.text),
    run_id: numOrNull(row.run_id),
    created: String(row.created),
  });
}

// ── чаты

export interface CreateChatInput {
  project_id: number;
  title?: string;
  agent_id?: number | null;
  time?: string;
}

/** Создаёт новый чат проекта. Все начальные поля и флаги ставятся явно. */
export function createChat(db: DatabaseSync, input: CreateChatInput): Chat {
  const projectId = checkId(input.project_id, "project_id");
  const title = input.title === undefined ? CHAT_DEFAULT_TITLE : checkTitle(input.title);
  const agentId = input.agent_id === undefined || input.agent_id === null ? null : checkId(input.agent_id, "agent_id");
  const at = checkTime(input.time ?? nowSecond());
  return withTx(db, () => {
    checkProject(db, projectId);
    if (agentId !== null) checkActiveAgent(db, agentId);
    const res = db
      .prepare(
        `INSERT INTO chats (project_id, title, agent_id, engine_session_id, session_engine, answered_id, archived_at, created, updated)
         VALUES (?, ?, ?, NULL, NULL, 0, NULL, ?, ?)`,
      )
      .run(projectId, title, agentId, at, at);
    return toChat(db.prepare("SELECT * FROM chats WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
  });
}

/** Чат проекта по id; несуществующий или из чужого проекта — undefined. */
export function getChat(db: DatabaseSync, projectId: number, chatId: number): Chat | undefined {
  const row = db.prepare("SELECT * FROM chats WHERE id = ? AND project_id = ?").get(chatId, projectId) as Row | undefined;
  return row ? toChat(row) : undefined;
}

export interface ListChatsOptions {
  /** false/не задано — только активные; true — включая архивные; "only" — только архивные. */
  archived?: boolean | "only";
  /** Только чаты с этим источником (`idea:<id>`). */
  source?: string;
}

/** Список чатов проекта, последние по активности сверху (updated DESC, id DESC). */
export function listChats(db: DatabaseSync, projectId: number, opts: ListChatsOptions = {}): Chat[] {
  let sql = "SELECT * FROM chats WHERE project_id = ?";
  if (opts.archived === "only") sql += " AND archived_at IS NOT NULL";
  else if (!opts.archived) sql += " AND archived_at IS NULL";
  const params: Param[] = [projectId];
  if (opts.source !== undefined) {
    sql += " AND source = ?";
    params.push(opts.source);
  }
  sql += " ORDER BY updated DESC, id DESC";
  return (db.prepare(sql).all(...params) as Row[]).map(toChat);
}

export interface UpdateChatInput {
  title?: string;
  archived?: boolean;
  agent_id?: number | null;
  time?: string;
}

/**
 * Правка чата проекта; чужой или несуществующий chatId — undefined, база не меняется.
 * Смена agent_id сбрасывает engine_session_id и session_engine в той же записи.
 */
export function updateChat(db: DatabaseSync, projectId: number, chatId: number, patch: UpdateChatInput): Chat | undefined {
  const parsed = UpdateChatSchema.safeParse({
    title: patch.title,
    archived: patch.archived,
    agent_id: patch.agent_id,
  });
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join(".") || "патч"}: ${i.message}`).join("; ");
    throw new DbError("invalid", `правка чата: ${why}`);
  }
  const at = checkTime(patch.time ?? nowSecond());
  const p = parsed.data;
  return withTx(db, () => {
    const cur = db.prepare("SELECT * FROM chats WHERE id = ? AND project_id = ?").get(chatId, projectId) as Row | undefined;
    if (!cur) return undefined;
    if (p.agent_id !== undefined && p.agent_id !== null) checkActiveAgent(db, p.agent_id);
    const sets: string[] = [];
    const params: Param[] = [];
    if (p.title !== undefined) {
      sets.push("title = ?");
      params.push(p.title);
    }
    if (p.archived !== undefined) {
      if (p.archived) {
        sets.push("archived_at = COALESCE(archived_at, ?)");
        params.push(at);
      } else {
        sets.push("archived_at = NULL");
      }
    }
    if (p.agent_id !== undefined) {
      sets.push("agent_id = ?");
      params.push(p.agent_id);
      if (p.agent_id !== numOrNull(cur.agent_id)) {
        sets.push("engine_session_id = NULL", "session_engine = NULL");
      }
    }
    sets.push("updated = ?");
    params.push(at);
    db.prepare(`UPDATE chats SET ${sets.join(", ")} WHERE id = ? AND project_id = ?`).run(...params, chatId, projectId);
    return getChat(db, projectId, chatId);
  });
}

// ── внутреннее состояние хода и сессия движка

export interface ChatTurnRow extends Chat {
  engine_session_id: string | null;
  session_engine: string | null;
  answered_id: number;
}

/** Внутреннее чтение чата для хода модели: включает сессию движка и answered_id. */
export function getChatTurnRow(db: DatabaseSync, chatId: number): ChatTurnRow | undefined {
  const row = db.prepare("SELECT * FROM chats WHERE id = ?").get(chatId) as Row | undefined;
  if (!row) return undefined;
  return {
    ...toChat(row),
    engine_session_id: strOrNull(row.engine_session_id),
    session_engine: strOrNull(row.session_engine),
    answered_id: Number(row.answered_id),
  };
}

export interface ChatSessionInput {
  agent_id: number | null;
  session_id: string;
  engine: string;
}

/** Сохраняет сессию движка, только если agent_id чата всё ещё тот же (иначе false). */
export function setChatSession(db: DatabaseSync, chatId: number, session: ChatSessionInput): boolean {
  if (session.agent_id !== null) checkId(session.agent_id, "agent_id");
  const sessionId = typeof session.session_id === "string" ? session.session_id.trim() : "";
  const engine = typeof session.engine === "string" ? session.engine.trim() : "";
  if (sessionId === "") throw new DbError("invalid", "пустой session_id");
  if (engine === "") throw new DbError("invalid", "пустой engine");
  const res = db
    .prepare("UPDATE chats SET engine_session_id = ?, session_engine = ? WHERE id = ? AND agent_id IS ?")
    .run(sessionId, engine, chatId, session.agent_id);
  return Number(res.changes) > 0;
}

/** Сбрасывает сохранённую сессию движка чата. */
export function clearChatSession(db: DatabaseSync, chatId: number): boolean {
  const res = db.prepare("UPDATE chats SET engine_session_id = NULL, session_engine = NULL WHERE id = ?").run(chatId);
  return Number(res.changes) > 0;
}

// ── сообщения и история треда

export interface AddChatMessageInput {
  chat_id: number;
  author: ChatAuthor;
  role_key?: string | null;
  model?: string | null;
  kind?: ChatMessageKind;
  text: string;
  run_id?: number | null;
  time?: string;
}

/**
 * Записывает сообщение в чат и обновляет chats.updated в одной транзакции.
 * Проверяет поля схемой shared, существование чата/агента и принадлежность run_id проекту чата.
 */
export function addChatMessage(db: DatabaseSync, input: AddChatMessageInput): ChatMessage {
  const at = checkTime(input.time ?? nowSecond());
  const roleKey = input.role_key ?? null;
  const model = input.model ?? null;
  const kind = input.kind ?? "message";
  const runId = input.run_id ?? null;
  if (roleKey !== null && (typeof roleKey !== "string" || roleKey.length > MAX_ROLE_KEY)) {
    throw new DbError("invalid", `role_key длиннее ${MAX_ROLE_KEY} символов`);
  }
  if (model !== null && (typeof model !== "string" || model.length > MAX_MODEL_NAME)) {
    throw new DbError("invalid", `model длиннее ${MAX_MODEL_NAME} символов`);
  }
  const parsed = ChatMessageSchema.safeParse({
    id: 1,
    chat_id: input.chat_id,
    author: input.author,
    role_key: roleKey,
    model,
    kind,
    text: input.text,
    run_id: runId,
    created: at,
  });
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join(".") || "сообщение"}: ${i.message}`).join("; ");
    throw new DbError("invalid", `сообщение чата: ${why}`);
  }
  if (parsed.data.author === "owner" && parsed.data.text.length > CHAT_TEXT_MAX) {
    throw new DbError("invalid", `текст сообщения владельца длиннее ${CHAT_TEXT_MAX} символов`);
  }
  const msg = parsed.data;
  return withTx(db, () => {
    const chat = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(msg.chat_id) as Row | undefined;
    if (!chat) throw new DbError("not_found", `чат ${msg.chat_id} не найден`);
    const projectId = Number(chat.project_id);
    if (msg.author.startsWith("agent:")) {
      const agentId = Number(msg.author.slice("agent:".length));
      if (!getAgent(db, agentId)) throw new DbError("not_found", `агент ${agentId} не найден`);
    }
    if (msg.run_id !== null) {
      const run = db.prepare("SELECT project_id FROM runs WHERE id = ?").get(msg.run_id) as Row | undefined;
      if (!run || Number(run.project_id) !== projectId) {
        throw new DbError("invalid", `прогон ${msg.run_id} не из проекта чата`);
      }
    }
    const res = db
      .prepare(
        `INSERT INTO chat_messages (chat_id, author, role_key, model, kind, text, run_id, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(msg.chat_id, msg.author, msg.role_key, msg.model, msg.kind, msg.text, msg.run_id, msg.created);
    db.prepare(
      "UPDATE chats SET updated = CASE WHEN updated < ? THEN ? ELSE updated END WHERE id = ? AND project_id = ?",
    ).run(msg.created, msg.created, msg.chat_id, projectId);
    return toMessage(db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
  });
}

export interface ListChatMessagesOptions {
  before?: number;
  limit?: number;
}

/** Страница сообщений чата от старых к новым с курсором next_before (null — старше нет). */
export function listChatMessages(db: DatabaseSync, chatId: number, opts: ListChatMessagesOptions = {}): ChatMessagePage {
  const before = opts.before === undefined ? undefined : checkId(opts.before, "before");
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1)) {
    throw new DbError("invalid", `неверный limit: ${String(opts.limit)}`);
  }
  const limit = Math.min(opts.limit ?? DEFAULT_PAGE_LIMIT, CHAT_PAGE_MAX);
  const where = before === undefined ? "chat_id = ?" : "chat_id = ? AND id < ?";
  const params: Param[] = before === undefined ? [chatId] : [chatId, before];
  const rows = db
    .prepare(`SELECT * FROM chat_messages WHERE ${where} ORDER BY id DESC LIMIT ?`)
    .all(...params, limit + 1) as Row[];
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).reverse().map(toMessage);
  const next_before = hasMore && items.length > 0 ? items[0]!.id : null;
  return ChatMessagePageSchema.parse({ items, next_before });
}

export interface ChatHistoryOptions {
  beforeId?: number;
  first: number;
  last: number;
}

export interface ChatHistory {
  first: ChatMessage[];
  last: ChatMessage[];
  skipped: number;
}

/** Первые first и последние last сообщений чата (строго до beforeId) и число пропущенных между ними. */
export function chatHistory(db: DatabaseSync, chatId: number, opts: ChatHistoryOptions): ChatHistory {
  const beforeId = opts.beforeId === undefined ? undefined : checkId(opts.beforeId, "beforeId");
  const firstCount = checkNonNegInt(opts.first, "first");
  const lastCount = checkNonNegInt(opts.last, "last");
  const where = beforeId === undefined ? "chat_id = ?" : "chat_id = ? AND id < ?";
  const params: Param[] = beforeId === undefined ? [chatId] : [chatId, beforeId];
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM chat_messages WHERE ${where}`).get(...params) as Row).n);
  if (total === 0) return { first: [], last: [], skipped: 0 };
  if (total <= firstCount + lastCount) {
    const all = (db.prepare(`SELECT * FROM chat_messages WHERE ${where} ORDER BY id ASC`).all(...params) as Row[]).map(toMessage);
    return { first: all.slice(0, firstCount), last: all.slice(firstCount), skipped: 0 };
  }
  const first =
    firstCount > 0
      ? (db.prepare(`SELECT * FROM chat_messages WHERE ${where} ORDER BY id ASC LIMIT ?`).all(...params, firstCount) as Row[]).map(toMessage)
      : [];
  const last =
    lastCount > 0
      ? (db.prepare(`SELECT * FROM chat_messages WHERE ${where} ORDER BY id DESC LIMIT ?`).all(...params, lastCount) as Row[])
          .reverse()
          .map(toMessage)
      : [];
  return { first, last, skipped: total - first.length - last.length };
}

// ── отвеченные сообщения владельца

/** Сообщения владельца в чате с id > answered_id, от старых к новым; адресованные ролям (@роль, role_key) — не основной модели. */
export function pendingOwnerMessages(db: DatabaseSync, chatId: number): ChatMessage[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM chat_messages m
       JOIN chats c ON c.id = m.chat_id
       WHERE m.chat_id = ? AND m.author = 'owner' AND m.id > c.answered_id AND m.role_key IS NULL
       ORDER BY m.id ASC`,
    )
    .all(chatId) as Row[];
  return rows.map(toMessage);
}

/** Сдвигает answered_id чата только вперёд (меньший или равный id ничего не меняет). */
export function markAnswered(db: DatabaseSync, chatId: number, uptoId: number): boolean {
  const target = checkNonNegInt(uptoId, "uptoId");
  return withTx(db, () => {
    if (target > 0) {
      const msg = db.prepare("SELECT chat_id FROM chat_messages WHERE id = ?").get(target) as Row | undefined;
      if (msg && Number(msg.chat_id) !== chatId) {
        throw new DbError("invalid", `сообщение ${target} не из чата ${chatId}`);
      }
    }
    const res = db.prepare("UPDATE chats SET answered_id = ? WHERE id = ? AND answered_id < ?").run(target, chatId, target);
    return Number(res.changes) > 0;
  });
}

// ── основная модель проекта и расход чата

/**
 * Основная модель чата проекта:
 * 1) агент из настроек project_chat_settings, если активен;
 * 2) иначе первый по id активный агент с role = 'lead';
 * 3) иначе undefined.
 */
export function resolveMainAgent(db: DatabaseSync, projectId: number): Agent | undefined {
  const row = db
    .prepare("SELECT agent_id FROM project_chat_settings WHERE project_id = ?")
    .get(projectId) as Row | undefined;
  const configuredId = row ? numOrNull(row.agent_id) : null;
  if (configuredId !== null) {
    const configured = getAgent(db, configuredId);
    if (configured && configured.archived_at === undefined) return configured;
  }
  return listActiveAgents(db).find((a) => a.role === "lead");
}

/** Настройка основной модели проекта: заданный владельцем agent_id и действующий main_agent_id. */
export function getChatSettings(db: DatabaseSync, projectId: number): ChatSettings {
  const row = db
    .prepare("SELECT agent_id FROM project_chat_settings WHERE project_id = ?")
    .get(projectId) as Row | undefined;
  const agentId = row ? numOrNull(row.agent_id) : null;
  const main = resolveMainAgent(db, projectId);
  return ChatSettingsSchema.parse({
    agent_id: agentId,
    main_agent_id: main ? main.id : null,
  });
}

/** Задаёт основную модель проекта (существующий активный агент) или сбрасывает в null (выбор по умолчанию). */
export function setChatSettings(db: DatabaseSync, projectId: number, agentId: number | null): ChatSettings {
  const pid = checkId(projectId, "project_id");
  const aid = agentId === null ? null : checkId(agentId, "agent_id");
  return withTx(db, () => {
    checkProject(db, pid);
    if (aid !== null) checkActiveAgent(db, aid);
    db.prepare(
      `INSERT INTO project_chat_settings (project_id, agent_id) VALUES (?, ?)
       ON CONFLICT (project_id) DO UPDATE SET agent_id = excluded.agent_id`,
    ).run(pid, aid);
    return getChatSettings(db, pid);
  });
}

/** chatSpentUsd для нескольких чатов одним запросом; чат без запусков — 0. */
export function chatsSpentUsd(db: DatabaseSync, chatIds: number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const id of chatIds) out.set(id, 0);
  if (chatIds.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT r.chat_id, SUM(u.cost_usd) AS total
       FROM (SELECT DISTINCT chat_id, run_id FROM chat_messages
             WHERE run_id IS NOT NULL AND chat_id IN (SELECT value FROM json_each(?))) r
       JOIN usage u ON u.run_id = r.run_id
       GROUP BY r.chat_id`,
    )
    .all(JSON.stringify(chatIds)) as Row[];
  for (const r of rows) out.set(Number(r.chat_id), Math.round(Number(r.total) * 1_000_000) / 1_000_000);
  return out;
}

/** Сумма usage.cost_usd по уникальным run_id сообщений чата. */
export function chatSpentUsd(db: DatabaseSync, chatId: number): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(u.cost_usd), 0) AS total
       FROM usage u
       WHERE u.run_id IN (
         SELECT DISTINCT run_id FROM chat_messages WHERE chat_id = ? AND run_id IS NOT NULL
       )`,
    )
    .get(chatId) as Row;
  return Math.round(Number(row.total) * 1_000_000) / 1_000_000;
}
