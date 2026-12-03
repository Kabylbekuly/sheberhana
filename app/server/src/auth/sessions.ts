import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { nowSecond } from "../core/time.ts";

// Вход людей (SPR-46-SERVER-USER_LOGIN): одноразовые коды ссылки из Telegram и сессии в куке.
// Ни код, ни секрет сессии в базе не хранятся — только SHA-256 (миграция 20261202-spr-46-server-user-login).

/** Срок ссылки входа: 10 минут. */
export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
/** Срок сессии без использования: 30 дней; каждое использование продлевает его. */
export const USER_SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

type Row = Record<string, unknown>;

/** Сессия человека в ответе API (без секрета и хеша). */
export interface UserSession {
  id: number;
  user_id: number;
  created: string;
  last_seen: string;
  user_agent: string;
}

/** SHA-256 hex кода или секрета: в базу пишется только он. */
export function secretHash(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Новый случайный секрет (256 бит, base64url). */
export function newSecret(): string {
  return crypto.randomBytes(32).toString("base64url");
}

const at = (ms: number) => nowSecond(new Date(ms));

/** Граница срока сессии: последнее использование не позже неё — сессия истекла. */
export function sessionCutoff(nowMs: number): string {
  return at(nowMs - USER_SESSION_TTL_MS);
}

function toSession(r: Row): UserSession {
  return {
    id: Number(r.id),
    user_id: Number(r.user_id),
    created: String(r.created),
    last_seen: String(r.last_seen),
    user_agent: typeof r.user_agent === "string" ? r.user_agent : "",
  };
}

// ── коды ссылки входа

/**
 * Новый код входа для человека; прежние неиспользованные коды этого человека гаснут (действует последняя ссылка).
 * Возвращает сам код — он уходит только в ссылку, в базе его хеш.
 */
export function issueLoginCode(db: DatabaseSync, userId: number, nowMs: number): { code: string; expiresMs: number } {
  const code = newSecret();
  const expiresMs = nowMs + LOGIN_CODE_TTL_MS;
  db.prepare("DELETE FROM user_login_codes WHERE user_id = ? AND used IS NULL").run(userId);
  // старые записи не копятся: использованные и просроченные больше суток назад убираются
  db.prepare("DELETE FROM user_login_codes WHERE expires_ms < ?").run(nowMs - 24 * 3600 * 1000);
  db.prepare("INSERT INTO user_login_codes (user_id, code_hash, created, expires_ms) VALUES (?, ?, ?, ?)").run(
    userId,
    secretHash(code),
    at(nowMs),
    expiresMs,
  );
  return { code, expiresMs };
}

/**
 * Обменять код на id человека: код один раз, до срока. Неизвестный, просроченный, повторный — null.
 * Отметка used ставится одним UPDATE с проверкой — два одновременных запроса с одним кодом не пройдут оба.
 */
export function redeemLoginCode(db: DatabaseSync, code: string, nowMs: number): number | null {
  if (code === "" || code.length > 200) return null;
  const row = db
    .prepare("UPDATE user_login_codes SET used = ? WHERE code_hash = ? AND used IS NULL AND expires_ms > ? RETURNING user_id")
    .get(at(nowMs), secretHash(code), nowMs) as Row | undefined;
  return row ? Number(row.user_id) : null;
}

// ── сессии

/** Новая сессия; секрет куки — вызывающий, в базе только его хеш. */
export function createUserSession(db: DatabaseSync, userId: number, secret: string, nowMs: number, userAgent: string): UserSession {
  const t = at(nowMs);
  const res = db
    .prepare("INSERT INTO user_sessions (user_id, token_hash, created, last_seen, user_agent) VALUES (?, ?, ?, ?, ?)")
    .run(userId, secretHash(secret), t, t, userAgent.slice(0, 300));
  return toSession(db.prepare("SELECT * FROM user_sessions WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
}

export interface TouchedSession {
  session: UserSession;
  /** Прежнее время использования — чтобы решить, обновлять ли куку. */
  previous_seen: string;
}

/**
 * Действующая сессия по секрету куки: не отозвана, использовалась не раньше 30 дней назад, человек не отключён.
 * Отмечает время использования (срок продлевается). Отключённый человек — все его сессии отзываются, ответ undefined.
 */
export function touchUserSession(db: DatabaseSync, secret: string, nowMs: number): TouchedSession | undefined {
  if (secret === "" || secret.length > 200) return undefined;
  const row = db
    .prepare(
      `SELECT s.*, u.disabled FROM user_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.revoked IS NULL`,
    )
    .get(secretHash(secret)) as Row | undefined;
  if (!row) return undefined;
  if (Number(row.disabled) === 1) {
    revokeAllUserSessions(db, Number(row.user_id), nowMs);
    return undefined;
  }
  if (!(String(row.last_seen) > sessionCutoff(nowMs))) return undefined;
  const t = at(nowMs);
  if (row.last_seen !== t) db.prepare("UPDATE user_sessions SET last_seen = ? WHERE id = ?").run(t, Number(row.id));
  return { session: toSession({ ...row, last_seen: t }), previous_seen: String(row.last_seen) };
}

/** Действующие сессии человека, от новых к старым. */
export function listUserSessions(db: DatabaseSync, userId: number, nowMs: number): UserSession[] {
  return (
    db
      .prepare("SELECT * FROM user_sessions WHERE user_id = ? AND revoked IS NULL AND last_seen > ? ORDER BY id DESC")
      .all(userId, sessionCutoff(nowMs)) as Row[]
  ).map(toSession);
}

/** Отозвать одну сессию человека; нет такой (или уже отозвана) — false. */
export function revokeUserSession(db: DatabaseSync, userId: number, sessionId: number, nowMs: number): boolean {
  return (
    Number(
      db.prepare("UPDATE user_sessions SET revoked = ? WHERE id = ? AND user_id = ? AND revoked IS NULL").run(at(nowMs), sessionId, userId)
        .changes,
    ) > 0
  );
}

/** Выход по секрету куки (POST /api/logout); нет такой сессии — false. */
export function revokeSessionBySecret(db: DatabaseSync, secret: string, nowMs: number): boolean {
  if (secret === "") return false;
  return Number(db.prepare("UPDATE user_sessions SET revoked = ? WHERE token_hash = ? AND revoked IS NULL").run(at(nowMs), secretHash(secret)).changes) > 0;
}

/** «Выйти везде»: все сессии человека; возвращает, сколько отозвано. Неиспользованные коды входа тоже гаснут. */
export function revokeAllUserSessions(db: DatabaseSync, userId: number, nowMs: number): number {
  db.prepare("DELETE FROM user_login_codes WHERE user_id = ? AND used IS NULL").run(userId);
  return Number(db.prepare("UPDATE user_sessions SET revoked = ? WHERE user_id = ? AND revoked IS NULL").run(at(nowMs), userId).changes);
}
