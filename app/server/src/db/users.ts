import type { DatabaseSync } from "node:sqlite";
import { OWNER_DEFAULT_NAME, OWNER_USER_ID, ProjectMemberSchema, UserSchema, parseUserWho } from "@sheberhana/shared";
import type { ProjectMember, ProjectMemberRole, PutProjectMembers, User } from "@sheberhana/shared";
import { DbError, withTx } from "./tx.ts";

// Люди и участники проектов (миграция 20261202-spr-46-server-users). Людей не удаляют: disabled = 1,
// история (подписи user:<id> в журналах) остаётся. Владелец — запись id = 1, её нельзя отключить.

type Row = Record<string, unknown>;

function toUser(r: Row): User {
  return UserSchema.parse({
    id: Number(r.id),
    name: String(r.name),
    telegram_user_id: r.telegram_user_id === null ? null : Number(r.telegram_user_id),
    telegram_username: r.telegram_username === null ? null : String(r.telegram_username),
    created: String(r.created),
    disabled: Number(r.disabled) === 1,
    is_owner: Number(r.id) === OWNER_USER_ID,
  });
}

export function listUsers(db: DatabaseSync): User[] {
  return (db.prepare("SELECT * FROM users ORDER BY id").all() as Row[]).map(toUser);
}

export function getUser(db: DatabaseSync, id: number): User | undefined {
  const r = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Row | undefined;
  return r ? toUser(r) : undefined;
}

export function userByTelegram(db: DatabaseSync, telegramUserId: number): User | undefined {
  const r = db.prepare("SELECT * FROM users WHERE telegram_user_id = ?").get(telegramUserId) as Row | undefined;
  return r ? toUser(r) : undefined;
}

export function createUser(db: DatabaseSync, u: { name: string; time: string }): User {
  const res = db.prepare("INSERT INTO users (name, created) VALUES (?, ?)").run(u.name, u.time);
  return getUser(db, Number(res.lastInsertRowid))!;
}

/** Переименовать или отключить/включить. Нет пользователя — undefined; отключить владельца — DbError("invalid"). */
export function patchUser(db: DatabaseSync, id: number, p: { name?: string | undefined; disabled?: boolean | undefined }): User | undefined {
  const user = getUser(db, id);
  if (!user) return undefined;
  if (p.disabled === true && id === OWNER_USER_ID) throw new DbError("invalid", "владельца отключить нельзя");
  if (p.name !== undefined) db.prepare("UPDATE users SET name = ? WHERE id = ?").run(p.name, id);
  if (p.disabled !== undefined) db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(p.disabled ? 1 : 0, id);
  return getUser(db, id);
}

/** Имя владельца: запись id = 1; нет (база до миграции) — «Владелец». */
export function ownerName(db: DatabaseSync): string {
  return getUser(db, OWNER_USER_ID)?.name ?? OWNER_DEFAULT_NAME;
}

/** Имя по подписи `user:<id>`; другая подпись или нет такого человека — undefined. */
export function whoName(db: DatabaseSync, who: string): string | undefined {
  const id = parseUserWho(who);
  return id === null ? undefined : getUser(db, id)?.name;
}

// ── участники проектов

function toMember(r: Row): ProjectMember {
  return ProjectMemberSchema.parse({
    user_id: Number(r.user_id),
    name: String(r.name),
    role: String(r.role),
    disabled: Number(r.disabled) === 1,
    added: String(r.added),
    added_by: r.added_by === null ? null : Number(r.added_by),
  });
}

export function listProjectMembers(db: DatabaseSync, projectId: number): ProjectMember[] {
  const rows = db
    .prepare(
      `SELECT pm.*, u.name, u.disabled FROM project_members pm JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ? ORDER BY pm.added, pm.user_id`,
    )
    .all(projectId) as Row[];
  return rows.map(toMember);
}

/** Сделать участником проекта; уже участник — роль не меняется. */
export function ensureProjectMember(
  db: DatabaseSync,
  m: { project_id: number; user_id: number; role: ProjectMemberRole; time: string; added_by: number | null },
): void {
  db.prepare("INSERT OR IGNORE INTO project_members (project_id, user_id, role, added, added_by) VALUES (?, ?, ?, ?, ?)").run(
    m.project_id,
    m.user_id,
    m.role,
    m.time,
    m.added_by,
  );
}

/**
 * Участники проекта целиком: кого нет в списке — убирается, новые добавляются, у оставшихся меняется роль
 * (дата и кто добавил у них прежние). Неизвестный пользователь — DbError("invalid").
 */
export function putProjectMembers(
  db: DatabaseSync,
  projectId: number,
  body: PutProjectMembers,
  by: { user_id: number | null; time: string },
): ProjectMember[] {
  return withTx(db, () => {
    for (const m of body.members) {
      if (!getUser(db, m.user_id)) throw new DbError("invalid", `пользователь ${m.user_id} не найден`);
    }
    const keep = new Set(body.members.map((m) => m.user_id));
    const current = db.prepare("SELECT user_id FROM project_members WHERE project_id = ?").all(projectId) as Row[];
    const del = db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?");
    for (const r of current) if (!keep.has(Number(r.user_id))) del.run(projectId, Number(r.user_id));
    const upsert = db.prepare(
      `INSERT INTO project_members (project_id, user_id, role, added, added_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role`,
    );
    for (const m of body.members) upsert.run(projectId, m.user_id, m.role, by.time, by.user_id);
    return listProjectMembers(db, projectId);
  });
}

// ── приглашения в чат проекта (SPR-45) → люди

function roomProject(db: DatabaseSync, roomId: number): number {
  const r = db.prepare("SELECT project_id FROM rooms WHERE id = ?").get(roomId) as Row | undefined;
  if (!r) throw new DbError("not_found", `комната ${roomId} не найдена`);
  return Number(r.project_id);
}

/**
 * Человек для приглашения: включённый пользователь с тем же именем (кроме владельца) или новый.
 * Он становится участником проекта комнаты (member, если ещё не участник).
 */
export function inviteUser(db: DatabaseSync, roomId: number, name: string, time: string): User {
  return withTx(db, () => {
    const projectId = roomProject(db, roomId);
    const found = db
      .prepare("SELECT * FROM users WHERE name = ? AND disabled = 0 AND id <> ? ORDER BY id LIMIT 1")
      .get(name, OWNER_USER_ID) as Row | undefined;
    const user = found ? toUser(found) : createUser(db, { name, time });
    ensureProjectMember(db, { project_id: projectId, user_id: user.id, role: "member", time, added_by: OWNER_USER_ID });
    return user;
  });
}

/** Запомнить человека в приглашении (колонка room_invites.user_id). */
export function setInviteUser(db: DatabaseSync, roomId: number, code: string, userId: number): void {
  db.prepare("UPDATE room_invites SET user_id = ? WHERE room_id = ? AND code = ?").run(userId, roomId, code);
}

export interface TelegramIdentity {
  user_id: number;
  username: string | null;
}

/**
 * `/join`: привязать Telegram к человеку приглашения и участника комнаты — к человеку.
 * Telegram уже у другого человека — берётся он (человек из приглашения, ещё без Telegram, перестаёт быть
 * участником этого проекта, если в его комнатах не состоит). У человека приглашения другой Telegram или он
 * отключён — DbError("conflict"). Приглашение до миграции (без user_id) — человек находится или создаётся по имени.
 */
export function bindInviteUser(
  db: DatabaseSync,
  inv: { invite_id: number; room_id: number; member_id: number; name: string },
  tg: TelegramIdentity,
  time: string,
): User {
  return withTx(db, () => {
    const projectId = roomProject(db, inv.room_id);
    const row = db.prepare("SELECT user_id FROM room_invites WHERE id = ?").get(inv.invite_id) as Row | undefined;
    let user = row && row.user_id !== null ? getUser(db, Number(row.user_id)) : undefined;
    user ??= inviteUser(db, inv.room_id, inv.name, time);
    const holder = userByTelegram(db, tg.user_id);
    if (holder && holder.id !== user.id) {
      if (user.telegram_user_id === null) {
        const inRoom = db
          .prepare("SELECT 1 FROM room_members m JOIN rooms r ON r.id = m.room_id WHERE m.user_id = ? AND r.project_id = ?")
          .get(user.id, projectId);
        if (!inRoom) db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?").run(projectId, user.id);
      }
      user = holder;
    } else if (user.telegram_user_id !== null && user.telegram_user_id !== tg.user_id) {
      throw new DbError("conflict", `${user.name} уже привязан к другому человеку в Telegram`);
    }
    if (user.disabled) throw new DbError("conflict", `пользователь ${user.name} отключён`);
    db.prepare("UPDATE users SET telegram_user_id = ?, telegram_username = ? WHERE id = ?").run(tg.user_id, tg.username, user.id);
    db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(user.id, inv.member_id);
    db.prepare("UPDATE room_invites SET user_id = ? WHERE id = ?").run(user.id, inv.invite_id);
    ensureProjectMember(db, { project_id: projectId, user_id: user.id, role: "member", time, added_by: OWNER_USER_ID });
    return getUser(db, user.id)!;
  });
}
