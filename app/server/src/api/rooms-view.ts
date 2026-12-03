import type { FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { MessageAttachmentsSchema, OWNER_USER_ID, parseMentions, parseUserWho, topicCode } from "@sheberhana/shared";
import type { RoomMessage, RoomMessageView, RoomTopic, Topic } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import type { BoardErrorCode } from "../core/errors.ts";
import { DbError } from "../db/tx.ts";
import { whoName } from "../db/users.ts";
import { actorOf } from "./users.ts";

// Вспомогательный модуль без маршрутов для api/rooms.ts: кто действует в комнате,
// разбор параметров/ошибок базы и представления сообщений и тем для ответов API.

export type Row = Record<string, unknown>;

/** Ключ владельца в комнате: токен, кука сайта, телефон и MCP действуют от него. */
const SITE_ACTOR = "owner";

/**
 * Кто действует в чате (SPR-50-SERVER-ROOM_ACTOR) — общий для api/rooms*.ts: человек со входом — `user:<id>`
 * (участник-человек комнаты с этим user_id), остальные — владелец «owner», как было.
 */
export function roomActor(req: FastifyRequest, db: DatabaseSync): string {
  const a = actorOf(req, db);
  return a.kind === "user" && a.user_id !== undefined && a.user_id !== OWNER_USER_ID ? `user:${a.user_id}` : SITE_ACTOR;
}

/** Зарезервированные ключи комнаты: их нельзя сопоставлять с именем участника-человека. */
const RESERVED_ACTOR_KEY = /^(?:owner|system|agent:.*|user:.*)$/i;

/**
 * Какому пользователю (users.id) принадлежит ключ автора/ведущего темы в комнате:
 * - «owner» → OWNER_USER_ID (1);
 * - «user:<id>» → <id>;
 * - иное имя (тема из Telegram, подписанная room_members.name) → users.id по привязке
 *   room_members.telegram_user_id = users.telegram_user_id, только если в комнате ровно один
 *   участник-человек с таким именем и telegram_user_id и нет расхождения с room_members.user_id.
 * Иначе null.
 */
export function topicAuthorUserId(db: DatabaseSync, roomId: number, author: string): number | null {
  if (author === SITE_ACTOR) return OWNER_USER_ID;
  const uid = parseUserWho(author);
  if (uid !== null) return uid;
  if (RESERVED_ACTOR_KEY.test(author)) return null;
  const rows = db
    .prepare(
      `SELECT m.user_id AS member_user_id, u.id AS tg_user_id
       FROM room_members m
       LEFT JOIN users u ON u.telegram_user_id = m.telegram_user_id AND u.disabled = 0
       WHERE m.room_id = ? AND m.kind = 'human' AND m.name = ? AND m.telegram_user_id IS NOT NULL`,
    )
    .all(roomId, author) as Row[];
  if (rows.length !== 1) return null;
  const r = rows[0]!;
  if (r.tg_user_id === null || r.tg_user_id === undefined) return null;
  const tgUid = Number(r.tg_user_id);
  if (r.member_user_id !== null && r.member_user_id !== undefined && Number(r.member_user_id) !== tgUid) return null;
  return tgUid;
}

/** Является ли действующий actor автором темы (сверка по user_id; для тем из Telegram — по привязке telegram_user_id → user_id). */
export function isTopicAuthor(db: DatabaseSync, roomId: number, actor: string, topicAuthor: string): boolean {
  const actorUid = actor === SITE_ACTOR ? OWNER_USER_ID : parseUserWho(actor);
  if (actorUid === null) return false;
  const authorUid = topicAuthorUserId(db, roomId, topicAuthor);
  return authorUid !== null && authorUid === actorUid;
}

/**
 * Ключи, которыми действующий подписан в комнате: `user:<id>` и (только если у человека привязан
 * telegram_user_id и в комнате ровно один такой участник с этим незарезервированным именем) имя
 * его участника Telegram. У владельца — только «owner».
 */
export function roomActorKeys(db: DatabaseSync, roomId: number, actor: string): Set<string> {
  const keys = new Set([actor]);
  const uid = parseUserWho(actor);
  if (uid === null) return keys;
  const rows = db
    .prepare(
      `SELECT m.name, m.user_id AS member_user_id
       FROM room_members m
       JOIN users u ON u.telegram_user_id = m.telegram_user_id AND u.disabled = 0
       WHERE m.room_id = ? AND m.kind = 'human' AND m.telegram_user_id IS NOT NULL AND u.id = ?`,
    )
    .all(roomId, uid) as Row[];
  for (const r of rows) {
    const name = String(r.name);
    if (RESERVED_ACTOR_KEY.test(name)) continue;
    if (r.member_user_id !== null && r.member_user_id !== undefined && Number(r.member_user_id) !== uid) continue;
    const n = Number(
      (
        db
          .prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND kind = 'human' AND name = ? AND telegram_user_id IS NOT NULL")
          .get(roomId, name) as Row
      ).n,
    );
    if (n === 1) keys.add(name);
  }
  return keys;
}

/** Роли действующего в комнате (участник-человек с его user_id); владелец — owner. */
export function roomActorRoles(db: DatabaseSync, roomId: number, actor: string): Set<string> {
  if (actor === SITE_ACTOR) return new Set(["owner"]);
  const uid = parseUserWho(actor);
  if (uid === null) return new Set();
  const rows = db.prepare("SELECT role FROM room_members WHERE room_id = ? AND kind = 'human' AND user_id = ?").all(roomId, uid) as Row[];
  return new Set(rows.map((r) => String(r.role)));
}

const DB_CODES: Record<string, BoardErrorCode> = {
  invalid: "bad_request",
  not_found: "not_found",
  forbidden: "forbidden",
  bad_move: "conflict",
  conflict: "conflict",
};

/** Ошибка слоя базы → ответ API (invalid — 400, bad_move — 409 и т. д.). */
export function fromDb<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DbError) throw new BoardError(DB_CODES[err.code] ?? "bad_request", err.message);
    throw err;
  }
}

export function posInt(raw: unknown, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const s = String(raw);
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new BoardError("bad_request", `Неверный параметр ${name}: нужно целое число больше 0`);
  return n;
}

/** Вложения исходного сообщения для копии; кривые данные — без вложений. */
export function copyAttachments(raw: unknown) {
  try {
    const v = MessageAttachmentsSchema.safeParse(JSON.parse(String(raw)));
    return v.success ? v.data : [];
  } catch {
    return [];
  }
}

/** С базой — к сообщению человека со входом (автор `user:<id>`) добавляется его имя (author_name). */
export function messageView(m: RoomMessage, db?: DatabaseSync): RoomMessageView {
  const name = db ? whoName(db, m.author) : undefined;
  return { ...m, mentions: parseMentions(m.text), ...(name !== undefined ? { author_name: name } : {}) };
}

export function topicView(t: Topic): RoomTopic {
  return { ...t, code: topicCode(t) };
}
