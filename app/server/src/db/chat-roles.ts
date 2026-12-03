import type { DatabaseSync } from "node:sqlite";
import {
  CHAT_PAGE_MAX,
  CHAT_ROLES_MAX,
  ChatMessageSchema,
  ChatRoleSchema,
  DateTimeSecSchema,
  ROLE_MODEL_DEFAULT,
  ROLE_MODEL_ENGINE,
  RoleModelSchema,
  chatModelLabel,
  roleShortTitle,
} from "@sheberhana/shared";
import type { ChatMessage, ChatRole, RoleModel } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { DbError, withTx } from "./tx.ts";

// Роли в чате проекта (SPR-60; миграция 20261207-spr-60-server-chat_roles_store): таблица «роль → модель»
// (role_models) и роли, добавленные в чат (chat_roles), с сессией движка и отметкой прочитанного.
// Модель роли — только Claude: model_id из models с engine = 'claude'. Наружу уходит DbError.

type Row = Record<string, unknown>;

const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function checkTime(time: string): string {
  if (!DateTimeSecSchema.safeParse(time).success) {
    throw new DbError("invalid", `время не в формате YYYY-MM-DD HH:MM:SS: ${String(time)}`);
  }
  return time;
}

function checkInt(value: unknown, what: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new DbError("invalid", `неверный ${what}: ${String(value)}`);
  }
  return value;
}

interface RoleRow {
  key: string;
  title: string;
}

function roleRow(db: DatabaseSync, key: string): RoleRow {
  const row = db.prepare("SELECT key, title FROM roles WHERE key = ?").get(key) as Row | undefined;
  if (!row) throw new DbError("not_found", `роль ${key} не найдена`);
  return { key: String(row.key), title: String(row.title) };
}

function checkChat(db: DatabaseSync, chatId: number): void {
  if (!db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) {
    throw new DbError("not_found", `чат ${chatId} не найден`);
  }
}

/** Модель Claude из каталога models: id, иначе invalid. Возвращает короткое имя (models.name или по id). */
function checkClaudeModel(db: DatabaseSync, model: unknown): { model: string; name: string } {
  if (typeof model !== "string" || model.trim() === "") throw new DbError("invalid", "модель не задана");
  const found = findClaudeModel(db, model);
  if (!found) throw new DbError("invalid", `модель ${model.trim()} — не модель Claude из каталога моделей`);
  return found;
}

/** Поиск модели Claude в каталоге models без исключений: нет в каталоге, не Claude или пустой id — null. */
export function findClaudeModel(db: DatabaseSync, model: unknown): { model: string; name: string } | null {
  if (typeof model !== "string" || model.trim() === "") return null;
  const id = model.trim();
  const row = db
    .prepare("SELECT name FROM models WHERE engine = ? AND model_id = ? LIMIT 1")
    .get(ROLE_MODEL_ENGINE, id) as Row | undefined;
  return row ? { model: id, name: modelName(String(row.name ?? ""), id) } : null;
}

const modelName = (name: string, id: string): string => (name.trim() !== "" ? name.trim() : chatModelLabel(id));

/** Короткое имя модели по каталогу; модели нет в каталоге — по id. */
function lookupModelName(db: DatabaseSync, engine: string, model: string): string {
  const row = db.prepare("SELECT name FROM models WHERE engine = ? AND model_id = ? LIMIT 1").get(engine, model) as
    | Row
    | undefined;
  return modelName(row ? String(row.name ?? "") : "", model);
}

// ── «роль → модель»

export interface RoleModelPair {
  engine: string;
  model: string;
}

/** Модель роли из таблицы; строки нет — ROLE_MODEL_DEFAULT на движке claude. */
export function getRoleModel(db: DatabaseSync, key: string): RoleModelPair {
  const row = db.prepare("SELECT engine, model FROM role_models WHERE role_key = ?").get(key) as Row | undefined;
  return row
    ? { engine: String(row.engine), model: String(row.model) }
    : { engine: ROLE_MODEL_ENGINE, model: ROLE_MODEL_DEFAULT };
}

function toRoleModel(db: DatabaseSync, role: RoleRow): RoleModel {
  const pair = getRoleModel(db, role.key);
  return RoleModelSchema.parse({
    role_key: role.key,
    title: role.title,
    engine: pair.engine,
    model: pair.model,
    model_name: lookupModelName(db, pair.engine, pair.model),
  });
}

/** Все роли справочника в его порядке с их моделью. */
export function listRoleModels(db: DatabaseSync): RoleModel[] {
  const rows = db.prepare("SELECT key, title FROM roles ORDER BY position, id").all() as Row[];
  return rows.map((r) => toRoleModel(db, { key: String(r.key), title: String(r.title) }));
}

/** Задаёт модель роли. Нет роли — not_found; модель не Claude из каталога — invalid. */
export function setRoleModel(db: DatabaseSync, key: string, model: string, time: string = nowSecond()): RoleModel {
  const at = checkTime(time);
  return withTx(db, () => {
    const role = roleRow(db, key);
    const m = checkClaudeModel(db, model);
    db.prepare(
      `INSERT INTO role_models (role_key, engine, model, updated) VALUES (?, ?, ?, ?)
       ON CONFLICT (role_key) DO UPDATE SET engine = excluded.engine, model = excluded.model, updated = excluded.updated`,
    ).run(role.key, ROLE_MODEL_ENGINE, m.model, at);
    return toRoleModel(db, role);
  });
}

// ── роли чата

function toChatRole(db: DatabaseSync, row: Row): ChatRole {
  const key = String(row.role_key);
  const title = String(row.title);
  const own = strOrNull(row.model);
  const pair = own !== null ? { engine: ROLE_MODEL_ENGINE, model: own } : getRoleModel(db, key);
  return ChatRoleSchema.parse({
    chat_id: Number(row.chat_id),
    role_key: key,
    title,
    short_title: roleShortTitle(title),
    engine: pair.engine,
    model: pair.model,
    model_name: lookupModelName(db, pair.engine, pair.model),
    source: own !== null ? "chat" : "default",
  });
}

const CHAT_ROLE_SELECT = `SELECT cr.chat_id, cr.role_key, cr.model, r.title
  FROM chat_roles cr JOIN roles r ON r.key = cr.role_key`;

/** Роли чата в порядке добавления; модель — замена в чате, иначе из «роль → модель». */
export function listChatRoles(db: DatabaseSync, chatId: number): ChatRole[] {
  const rows = db.prepare(`${CHAT_ROLE_SELECT} WHERE cr.chat_id = ? ORDER BY cr.id`).all(chatId) as Row[];
  return rows.map((r) => toChatRole(db, r));
}

/** Одна роль чата; нет в чате — undefined. */
export function getChatRole(db: DatabaseSync, chatId: number, key: string): ChatRole | undefined {
  const row = db.prepare(`${CHAT_ROLE_SELECT} WHERE cr.chat_id = ? AND cr.role_key = ?`).get(chatId, key) as
    | Row
    | undefined;
  return row ? toChatRole(db, row) : undefined;
}

/**
 * Добавляет роль в чат. Нет чата или роли — not_found; роль уже в чате или в чате уже CHAT_ROLES_MAX ролей — conflict.
 * seen_id новой роли — 0: что ей показать из прежней ленты, решает ход роли (chatMessagesAfter с limit).
 */
export function addChatRole(db: DatabaseSync, chatId: number, key: string, time: string = nowSecond()): ChatRole {
  const at = checkTime(time);
  return withTx(db, () => {
    checkChat(db, chatId);
    const role = roleRow(db, key);
    if (db.prepare("SELECT 1 FROM chat_roles WHERE chat_id = ? AND role_key = ?").get(chatId, role.key)) {
      throw new DbError("conflict", `роль ${role.key} уже в чате`);
    }
    const count = Number((db.prepare("SELECT COUNT(*) AS n FROM chat_roles WHERE chat_id = ?").get(chatId) as Row).n);
    if (count >= CHAT_ROLES_MAX) throw new DbError("conflict", `в чате уже ${CHAT_ROLES_MAX} роли — больше нельзя`);
    db.prepare("INSERT INTO chat_roles (chat_id, role_key, created) VALUES (?, ?, ?)").run(chatId, role.key, at);
    return getChatRole(db, chatId, role.key)!;
  });
}

/** Убирает роль из чата; false — её там не было. */
export function removeChatRole(db: DatabaseSync, chatId: number, key: string): boolean {
  return db.prepare("DELETE FROM chat_roles WHERE chat_id = ? AND role_key = ?").run(chatId, key).changes > 0;
}

/**
 * Модель роли в этом чате; null — вернуть модель из «роль → модель». Модель не Claude из каталога — invalid.
 * Смена значения сбрасывает сессию движка роли: новая модель начинает разговор заново. Повтор того же значения
 * сессию не трогает. Роли нет в чате — undefined.
 */
export function setChatRoleModel(db: DatabaseSync, chatId: number, key: string, model: string | null): ChatRole | undefined {
  const own = model === null ? null : checkClaudeModel(db, model).model;
  return withTx(db, () => {
    const res = db
      .prepare(
        `UPDATE chat_roles SET
           engine_session_id = CASE WHEN model IS ?1 THEN engine_session_id ELSE NULL END,
           session_model = CASE WHEN model IS ?1 THEN session_model ELSE NULL END,
           model = ?1
         WHERE chat_id = ?2 AND role_key = ?3`,
      )
      .run(own, chatId, key);
    return res.changes > 0 ? getChatRole(db, chatId, key) : undefined;
  });
}

export interface ChatRoleSession {
  session_id: string | null;
  model: string | null;
  seen_id: number;
}

/** Сессия движка роли в чате и последний увиденный id; роли нет в чате — undefined. */
export function getChatRoleSession(db: DatabaseSync, chatId: number, key: string): ChatRoleSession | undefined {
  const row = db
    .prepare("SELECT engine_session_id, session_model, seen_id FROM chat_roles WHERE chat_id = ? AND role_key = ?")
    .get(chatId, key) as Row | undefined;
  if (!row) return undefined;
  return { session_id: strOrNull(row.engine_session_id), model: strOrNull(row.session_model), seen_id: Number(row.seen_id) };
}

/** Записывает сессию движка роли (null — сбросить); false — роли нет в чате. */
export function setChatRoleSession(
  db: DatabaseSync,
  chatId: number,
  key: string,
  session: { session_id: string | null; model: string | null },
): boolean {
  const sid = session.session_id;
  const model = session.model;
  if (sid !== null && (typeof sid !== "string" || sid === "")) throw new DbError("invalid", "пустой id сессии");
  if (model !== null && (typeof model !== "string" || model === "")) throw new DbError("invalid", "пустая модель сессии");
  return (
    db
      .prepare("UPDATE chat_roles SET engine_session_id = ?, session_model = ? WHERE chat_id = ? AND role_key = ?")
      .run(sid, model, chatId, key).changes > 0
  );
}

/** Отмечает, что роль видела сообщения до id включительно; отметка только растёт. false — роли нет в чате. */
export function markRoleSeen(db: DatabaseSync, chatId: number, key: string, id: number): boolean {
  const upto = checkInt(id, "id сообщения", 0);
  return (
    db
      .prepare("UPDATE chat_roles SET seen_id = MAX(seen_id, ?) WHERE chat_id = ? AND role_key = ?")
      .run(upto, chatId, key).changes > 0
  );
}

export interface ChatMessagesAfter {
  items: ChatMessage[];
  /** Сколько сообщений после afterId не вошло: самые старые из новых. */
  skipped: number;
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

/** Сообщения чата с id > afterId от старых к новым; больше limit — последние limit, остальные в skipped. */
export function chatMessagesAfter(db: DatabaseSync, chatId: number, afterId: number, limit: number): ChatMessagesAfter {
  const after = checkInt(afterId, "afterId", 0);
  const lim = checkInt(limit, "limit", 1);
  if (lim > CHAT_PAGE_MAX) throw new DbError("invalid", `limit не больше ${CHAT_PAGE_MAX}`);
  const total = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ? AND id > ?").get(chatId, after) as Row).n,
  );
  const rows = db
    .prepare("SELECT * FROM chat_messages WHERE chat_id = ? AND id > ? ORDER BY id DESC LIMIT ?")
    .all(chatId, after, lim) as Row[];
  return { items: rows.reverse().map(toMessage), skipped: Math.max(0, total - rows.length) };
}
