import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PhoneSessionSchema } from "@sheberhana/shared";
import type { PhoneSession } from "@sheberhana/shared";

type Row = Record<string, unknown>;

/** SHA-256 секрета куки входа: сам секрет в базе не хранится. */
export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function toSession(row: Row): PhoneSession {
  return PhoneSessionSchema.parse({
    id: row.id,
    created: row.created,
    last_seen: typeof row.last_seen === "string" ? row.last_seen : null,
    user_agent: typeof row.user_agent === "string" ? row.user_agent : "",
  });
}

/** Новый вход с телефона; секрет куки — вызывающий, в базе только его хеш. */
export function insertPairSession(db: DatabaseSync, token: string, created: string, userAgent: string): PhoneSession {
  const res = db
    .prepare("INSERT INTO pair_sessions (token_hash, created, user_agent) VALUES (?, ?, ?)")
    .run(hashSessionToken(token), created, userAgent.slice(0, 300));
  return toSession(db.prepare("SELECT * FROM pair_sessions WHERE id = ?").get(Number(res.lastInsertRowid))!);
}

/**
 * Действующий (не отозванный и не старше срока) вход по секрету куки; отмечает время последнего входа.
 * `createdAfter` — граница срока (время создания строго позже неё): срок входа проверяет сервер, а не только Max-Age куки.
 */
export function touchPairSession(
  db: DatabaseSync,
  token: string,
  now: string,
  createdAfter?: string,
): PhoneSession | undefined {
  if (token === "") return undefined;
  const row = db
    .prepare("SELECT * FROM pair_sessions WHERE token_hash = ? AND revoked IS NULL")
    .get(hashSessionToken(token));
  if (!row) return undefined;
  if (createdAfter !== undefined && !(String(row.created) > createdAfter)) return undefined;
  if (row.last_seen !== now) db.prepare("UPDATE pair_sessions SET last_seen = ? WHERE id = ?").run(now, row.id as number);
  return toSession({ ...row, last_seen: now });
}

/** Действующие входы, от новых к старым; `createdAfter` — граница срока, как в `touchPairSession`. */
export function listPairSessions(db: DatabaseSync, createdAfter?: string): PhoneSession[] {
  if (createdAfter === undefined)
    return db.prepare("SELECT * FROM pair_sessions WHERE revoked IS NULL ORDER BY id DESC").all().map(toSession);
  return db
    .prepare("SELECT * FROM pair_sessions WHERE revoked IS NULL AND created > ? ORDER BY id DESC")
    .all(createdAfter)
    .map(toSession);
}

/** Отозвать все входы с телефона; возвращает, сколько отозвано. */
export function revokeAllPairSessions(db: DatabaseSync, now: string): number {
  return Number(db.prepare("UPDATE pair_sessions SET revoked = ? WHERE revoked IS NULL").run(now).changes);
}
