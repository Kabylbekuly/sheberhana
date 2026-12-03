import type { DatabaseSync } from "node:sqlite";
import { AuthorKeySchema, DateTimeSecSchema, MemberRoleSchema, MessageAttachmentsSchema, RoomSchema } from "@sheberhana/shared";
import type { MemberKind, MemberRole, MessageAttachment, Room } from "@sheberhana/shared";
import { DbError } from "./tx.ts";

// Общие типы строк, разбор и проверки участников для модулей комнаты (rooms.ts, room-topics.ts, room-messages.ts).

export type Row = Record<string, unknown>;
export type Param = string | number | null;

export const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
export const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** Время записи проверяется до INSERT/UPDATE: при чтении строки разбираются схемой, и кривое время сломало бы всю ленту. */
export function checkTime(time: string): string {
  if (!DateTimeSecSchema.safeParse(time).success) throw new DbError("invalid", `время не в формате YYYY-MM-DD HH:MM:SS: ${String(time)}`);
  return time;
}

/** Ключи, которые не может носить человек: их смысл задаёт сервис. */
export const RESERVED_KEY = /^(?:system|agent:.*)$/i;

export interface Membership {
  key: string;
  kind: MemberKind;
  /** Роли участника в комнате по порядку записи; у владельца первая — owner. */
  roles: MemberRole[];
}

/**
 * Участник комнаты по ключу: «owner» — владелец, участник всегда (human, роль owner и роли из room_members);
 * «agent:<id>» — агент из room_members; иное имя — человек из room_members. Не участник (в т. ч. system) — undefined.
 */
export function membership(db: DatabaseSync, roomId: number, key: string): Membership | undefined {
  if (key === "system") return undefined;
  const m = /^agent:(\d+)$/.exec(key);
  if (!m && key !== "owner" && RESERVED_KEY.test(key)) return undefined;
  const rows = (
    m
      ? db.prepare("SELECT role FROM room_members WHERE room_id = ? AND kind = 'agent' AND agent_id = ? ORDER BY id").all(roomId, Number(m[1]))
      : db.prepare("SELECT role FROM room_members WHERE room_id = ? AND kind = 'human' AND name = ? ORDER BY id").all(roomId, key)
  ) as Row[];
  // человек со входом (SPR-46-SERVER-USER_LOGIN): ключ user:<id> — участник-человек комнаты с этим user_id
  const u = /^user:([1-9]\d*)$/.exec(key);
  const byUser = u
    ? (db.prepare("SELECT role FROM room_members WHERE room_id = ? AND kind = 'human' AND user_id = ? ORDER BY id").all(roomId, Number(u[1])) as Row[])
    : rows;
  const roles = byUser.map((r) => String(r.role) as MemberRole);
  if (key === "owner") return { key, kind: "human", roles: ["owner", ...roles.filter((r) => r !== "owner")] };
  if (roles.length === 0) return undefined;
  return { key, kind: m ? "agent" : "human", roles };
}

/** Участник комнаты по ключу (обрезанному); пустой ключ — invalid, не участник — forbidden. */
export function requireMember(db: DatabaseSync, roomId: number, raw: string): Membership {
  const parsed = AuthorKeySchema.safeParse(raw);
  if (!parsed.success) throw new DbError("invalid", "пустой или слишком длинный ключ участника");
  const found = membership(db, roomId, parsed.data);
  if (!found) throw new DbError("forbidden", `${parsed.data} не участник комнаты ${roomId}`);
  return found;
}

/** Роль, которой участник подписывает сообщение: одна из его ролей в комнате; не задана — первая. Чужая роль — forbidden. */
export function pickRole(member: Membership, wanted: string | null | undefined): MemberRole {
  if (wanted === undefined || wanted === null) return member.roles[0]!;
  const role = MemberRoleSchema.safeParse(wanted);
  if (!role.success) throw new DbError("invalid", `неизвестная роль ${String(wanted).slice(0, 50)}`);
  if (!member.roles.includes(role.data)) throw new DbError("forbidden", `${member.key} не в роли ${role.data} в этой комнате`);
  return role.data;
}

/** Вложения из базы: не JSON, не массив или не по схеме — пустой список. */
export function parseAttachments(raw: unknown): MessageAttachment[] {
  try {
    const v = MessageAttachmentsSchema.safeParse(JSON.parse(String(raw)));
    return v.success ? v.data : [];
  } catch {
    return [];
  }
}

export function toRoom(r: Row): Room {
  return RoomSchema.parse({
    id: Number(r.id),
    project_id: Number(r.project_id),
    title: String(r.title),
    spend_cap_day: Number(r.spend_cap_day),
    spend_cap_topic: Number(r.spend_cap_topic),
    created: String(r.created),
  });
}

export function getRoom(db: DatabaseSync, id: number): Room | undefined {
  const r = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id) as Row | undefined;
  return r ? toRoom(r) : undefined;
}

/** Запись перехода темы в topic_status_log; вызывать в транзакции перевода. who — ключ участника или system. */
export function logTopicStatus(db: DatabaseSync, topicId: number, from: string, to: string, who: string, at: string): void {
  db.prepare("INSERT INTO topic_status_log (topic_id, from_status, to_status, at, who) VALUES (?, ?, ?, ?, ?)").run(topicId, from, to, at, who);
}
