import type { DatabaseSync } from "node:sqlite";
import { MemberRoleSchema, RoomTelegramMemberSchema } from "@sheberhana/shared";
import type { MemberRole, RoomTelegramMember } from "@sheberhana/shared";
import { addMember } from "./rooms.ts";
import { bindInviteUser, inviteUser, setInviteUser } from "./users.ts";
import { DbError, withTx } from "./tx.ts";

// Связь комнаты с группой Telegram и люди группы (миграция 20261201-spr-45-server-tg_room_link).
// Время — YYYY-MM-DD HH:MM:SS: сроки кодов сравниваются строками.

type Row = Record<string, unknown>;

export interface RoomChannel {
  id: number;
  room_id: number;
  kind: "telegram";
  chat_id: number | null;
  title: string;
  is_forum: boolean;
  linked_at: string | null;
  link_code: string | null;
  link_expires: string | null;
}

function toChannel(r: Row): RoomChannel {
  return {
    id: Number(r.id),
    room_id: Number(r.room_id),
    kind: "telegram",
    chat_id: r.chat_id === null ? null : Number(r.chat_id),
    title: String(r.title),
    is_forum: Number(r.is_forum) === 1,
    linked_at: r.linked_at === null ? null : String(r.linked_at),
    link_code: r.link_code === null ? null : String(r.link_code),
    link_expires: r.link_expires === null ? null : String(r.link_expires),
  };
}

/** Канал Telegram комнаты (связанный или с выданным кодом); нет — undefined. */
export function getRoomTelegram(db: DatabaseSync, roomId: number): RoomChannel | undefined {
  const r = db.prepare("SELECT * FROM room_channels WHERE room_id = ? AND kind = 'telegram'").get(roomId) as Row | undefined;
  return r ? toChannel(r) : undefined;
}

/** Комната, связанная с группой chatId; нет — undefined. */
export function roomTelegramByChat(db: DatabaseSync, chatId: number): RoomChannel | undefined {
  const r = db.prepare("SELECT * FROM room_channels WHERE kind = 'telegram' AND chat_id = ?").get(chatId) as Row | undefined;
  return r ? toChannel(r) : undefined;
}

/** Есть ли хоть одна связанная группа или действующий код связи (тогда опрос нужен и без чата владельца). */
export function anyRoomTelegram(db: DatabaseSync, now: string): boolean {
  const r = db
    .prepare(
      `SELECT 1 FROM room_channels WHERE kind = 'telegram' AND (chat_id IS NOT NULL OR (link_code IS NOT NULL AND link_expires > ?))
       UNION ALL SELECT 1 FROM room_invites WHERE used_at IS NULL AND expires > ? LIMIT 1`,
    )
    .get(now, now);
  return r !== undefined;
}

/** Новый код связи группы для комнаты (прежний код перестаёт действовать; связь, если была, остаётся до /link). */
export function setRoomLinkCode(db: DatabaseSync, roomId: number, code: string, expires: string): RoomChannel {
  db.prepare(
    `INSERT INTO room_channels (room_id, kind, link_code, link_expires) VALUES (?, 'telegram', ?, ?)
     ON CONFLICT (room_id, kind) DO UPDATE SET link_code = excluded.link_code, link_expires = excluded.link_expires`,
  ).run(roomId, code, expires);
  return getRoomTelegram(db, roomId)!;
}

/** Действующий (не истёкший) код связи → канал комнаты; иначе undefined. */
export function findRoomLinkCode(db: DatabaseSync, code: string, now: string): RoomChannel | undefined {
  const r = db
    .prepare("SELECT * FROM room_channels WHERE kind = 'telegram' AND link_code = ? AND link_expires > ?")
    .get(code, now) as Row | undefined;
  return r ? toChannel(r) : undefined;
}

export interface LinkGroup {
  room_id: number;
  chat_id: number;
  title: string;
  is_forum: boolean;
  time: string;
}

/**
 * Связать группу с комнатой и погасить код. Группа уже связана с другой комнатой — conflict;
 * прежняя группа этой комнаты отвязывается (одна комната — одна группа).
 */
export function linkRoomTelegram(db: DatabaseSync, g: LinkGroup): RoomChannel {
  return withTx(db, () => {
    const other = roomTelegramByChat(db, g.chat_id);
    if (other && other.room_id !== g.room_id) throw new DbError("conflict", "группа уже связана с чатом другого проекта");
    db.prepare(
      `INSERT INTO room_channels (room_id, kind, chat_id, title, is_forum, linked_at) VALUES (?, 'telegram', ?, ?, ?, ?)
       ON CONFLICT (room_id, kind) DO UPDATE SET chat_id = excluded.chat_id, title = excluded.title, is_forum = excluded.is_forum,
         linked_at = excluded.linked_at, link_code = NULL, link_expires = NULL`,
    ).run(g.room_id, g.chat_id, g.title, g.is_forum ? 1 : 0, g.time);
    return getRoomTelegram(db, g.room_id)!;
  });
}

/** Отвязать группу и погасить код; false — связи и кода не было. */
export function unlinkRoomTelegram(db: DatabaseSync, roomId: number): boolean {
  return Number(db.prepare("DELETE FROM room_channels WHERE room_id = ? AND kind = 'telegram'").run(roomId).changes) > 0;
}

// ── люди группы

function toTgMember(r: Row): RoomTelegramMember {
  return RoomTelegramMemberSchema.parse({
    member_id: Number(r.id),
    name: String(r.name),
    role: String(r.role),
    telegram_user_id: Number(r.telegram_user_id),
    telegram_username: r.telegram_username === null ? null : String(r.telegram_username),
    display_name: r.display_name === null ? null : String(r.display_name),
  });
}

/** Участники комнаты, привязанные к Telegram. */
export function listRoomTelegramMembers(db: DatabaseSync, roomId: number): RoomTelegramMember[] {
  const rows = db
    .prepare("SELECT * FROM room_members WHERE room_id = ? AND telegram_user_id IS NOT NULL ORDER BY id")
    .all(roomId) as Row[];
  return rows.map(toTgMember);
}

/** Участник комнаты по id в Telegram; нет — undefined. */
export function roomMemberByTelegram(db: DatabaseSync, roomId: number, userId: number): RoomTelegramMember | undefined {
  const r = db.prepare("SELECT * FROM room_members WHERE room_id = ? AND telegram_user_id = ?").get(roomId, userId) as Row | undefined;
  return r ? toTgMember(r) : undefined;
}

export interface NewInvite {
  room_id: number;
  code: string;
  name: string;
  role: MemberRole;
  expires: string;
  time: string;
}

export function createRoomInvite(db: DatabaseSync, i: NewInvite): void {
  const role = MemberRoleSchema.exclude(["owner"]).safeParse(i.role);
  if (!role.success) throw new DbError("invalid", `роль ${String(i.role).slice(0, 50)} нельзя выдать приглашением`);
  db.prepare("INSERT INTO room_invites (room_id, code, name, role, expires, created) VALUES (?, ?, ?, ?, ?, ?)").run(
    i.room_id,
    i.code,
    i.name,
    role.data,
    i.expires,
    i.time,
  );
  // SPR-46: приглашённый — человек (users) и участник проекта
  setInviteUser(db, i.room_id, i.code, inviteUser(db, i.room_id, i.name, i.time).id);
}

export interface InviteRow {
  id: number;
  room_id: number;
  name: string;
  role: MemberRole;
}

/** Действующее приглашение (не использовано, не истекло); иначе undefined. */
export function findRoomInvite(db: DatabaseSync, code: string, now: string): InviteRow | undefined {
  const r = db.prepare("SELECT * FROM room_invites WHERE code = ? AND used_at IS NULL AND expires > ?").get(code, now) as Row | undefined;
  return r ? { id: Number(r.id), room_id: Number(r.room_id), name: String(r.name), role: String(r.role) as MemberRole } : undefined;
}

export interface TelegramPerson {
  user_id: number;
  username: string | null;
  display_name: string | null;
}

/**
 * Принять приглашение: участник-человек (имя, роль) комнаты получает telegram_user_id, код гасится.
 * Человек уже в комнате через Telegram или у участника другой id в Telegram — conflict, код не гасится.
 */
export function acceptRoomInvite(db: DatabaseSync, invite: InviteRow, who: TelegramPerson, time: string): RoomTelegramMember {
  return withTx(db, () => {
    const used = db.prepare("SELECT used_at FROM room_invites WHERE id = ?").get(invite.id) as Row | undefined;
    if (!used || used.used_at !== null) throw new DbError("conflict", "приглашение уже использовано");
    if (roomMemberByTelegram(db, invite.room_id, who.user_id)) throw new DbError("conflict", "вы уже в чате проекта");
    const m = addMember(db, { room_id: invite.room_id, kind: "human", name: invite.name, role: invite.role });
    const row = db.prepare("SELECT telegram_user_id FROM room_members WHERE id = ?").get(m.id) as Row;
    if (row.telegram_user_id !== null && Number(row.telegram_user_id) !== who.user_id) {
      throw new DbError("conflict", `участник ${invite.name} уже привязан к другому человеку в Telegram`);
    }
    db.prepare("UPDATE room_members SET telegram_user_id = ?, telegram_username = ?, display_name = ? WHERE id = ?").run(
      who.user_id,
      who.username,
      who.display_name,
      m.id,
    );
    db.prepare("UPDATE room_invites SET used_at = ?, member_id = ? WHERE id = ?").run(time, m.id, invite.id);
    // SPR-46: Telegram привязывается к человеку, участник комнаты ссылается на него
    bindInviteUser(db, { invite_id: invite.id, room_id: invite.room_id, member_id: m.id, name: invite.name }, { user_id: who.user_id, username: who.username }, time);
    return roomMemberByTelegram(db, invite.room_id, who.user_id)!;
  });
}

// ── незнакомцы

/**
 * Отметить ответ незнакомцу, если с прошлого прошло не меньше `since` (строка времени «сейчас − сутки»).
 * true — отвечать (отметка записана), false — уже отвечали недавно.
 */
export function markStrangerReply(db: DatabaseSync, roomId: number, userId: number, now: string, since: string): boolean {
  const res = db
    .prepare(
      `INSERT INTO room_telegram_strangers (room_id, telegram_user_id, replied_at) VALUES (?, ?, ?)
       ON CONFLICT (room_id, telegram_user_id) DO UPDATE SET replied_at = excluded.replied_at WHERE replied_at <= ?`,
    )
    .run(roomId, userId, now, since);
  return Number(res.changes) > 0;
}
