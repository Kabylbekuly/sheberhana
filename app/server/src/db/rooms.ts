import type { DatabaseSync } from "node:sqlite";
import { AuthorKeySchema, MemberKindSchema, MemberRoleSchema, RoomMemberSchema } from "@sheberhana/shared";
import type { MemberKind, MemberRole, Room, RoomMember } from "@sheberhana/shared";
import { DbError, withTx } from "./tx.ts";
import { RESERVED_KEY, checkTime, getRoom, numOrNull, toRoom } from "./room-common.ts";
import type { Row } from "./room-common.ts";

export { getRoom } from "./room-common.ts";
export {
  createTopic,
  getTopic,
  getTopicByNum,
  linkTopics,
  listTopicLinks,
  listTopicStatusLog,
  listTopics,
  moveTopic,
  reopenCase,
  updateTopic,
} from "./room-topics.ts";
export type { NewTopic, TopicFilter, TopicPatch, TopicStatusChange } from "./room-topics.ts";
export {
  addMessage,
  addProposal,
  addSystemMessage,
  getProposal,
  listMessages,
  listProposals,
  listVotes,
  setProposalStatus,
  vote,
} from "./room-messages.ts";
export type { MessageInput, MessageQuery, NewProposal, VoteInput } from "./room-messages.ts";

// Чат команды: комнаты и участники (миграция 20261201-spr-43-server-room).
// Темы, ссылки и журнал статусов — room-topics.ts; сообщения, предложения и голоса — room-messages.ts; общие помощники — room-common.ts.
// Время передаёт вызывающий: YYYY-MM-DD HH:MM:SS.

// ── комнаты

export function getProjectRoom(db: DatabaseSync, projectId: number): Room | undefined {
  const r = db.prepare("SELECT * FROM rooms WHERE project_id = ?").get(projectId) as Row | undefined;
  return r ? toRoom(r) : undefined;
}

/** Комната проекта; создаётся при первом обращении (одна на проект). */
export function ensureProjectRoom(db: DatabaseSync, projectId: number, title: string, time: string): Room {
  checkTime(time);
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) throw new DbError("not_found", `проект ${projectId} не найден`);
  db.prepare("INSERT INTO rooms (project_id, title, created) VALUES (?, ?, ?) ON CONFLICT (project_id) DO NOTHING").run(projectId, title, time);
  return getProjectRoom(db, projectId)!;
}

// ── участники

function toMember(r: Row): RoomMember {
  return RoomMemberSchema.parse({
    id: Number(r.id),
    room_id: Number(r.room_id),
    kind: String(r.kind),
    agent_id: numOrNull(r.agent_id),
    name: String(r.name),
    role: String(r.role),
    on_duty: Number(r.on_duty) === 1,
  });
}

export interface NewMember {
  room_id: number;
  kind: MemberKind;
  agent_id?: number | null;
  name?: string;
  role: MemberRole;
  on_duty?: boolean;
}

/** Участник комнаты; повторное добавление той же пары (кто, роль) возвращает существующую запись и обновляет on_duty, если он задан. */
export function addMember(db: DatabaseSync, m: NewMember): RoomMember {
  if (!MemberKindSchema.safeParse(m.kind).success) throw new DbError("invalid", `неизвестный вид участника ${String(m.kind).slice(0, 50)}`);
  if (!MemberRoleSchema.safeParse(m.role).success) throw new DbError("invalid", `неизвестная роль ${String(m.role).slice(0, 50)}`);
  const agentId = m.kind === "agent" ? (m.agent_id ?? null) : null;
  const name = m.kind === "human" ? (m.name ?? "").trim() : "";
  if (m.kind === "agent" && agentId === null) throw new DbError("invalid", "участник-агент без agent_id");
  if (m.kind === "human") {
    const parsed = AuthorKeySchema.safeParse(name);
    if (!parsed.success) throw new DbError("invalid", "участник-человек без имени или с длинным именем");
    if (RESERVED_KEY.test(name)) throw new DbError("invalid", `имя ${name} зарезервировано`);
  }
  return withTx(db, () => {
    if (!getRoom(db, m.room_id)) throw new DbError("not_found", `комната ${m.room_id} не найдена`);
    // Агенты в sheberhana общие для всех проектов (у agents нет project_id): проверяем, что агент есть и не в архиве.
    if (agentId !== null) {
      const a = db.prepare("SELECT archived_at FROM agents WHERE id = ?").get(agentId) as Row | undefined;
      if (!a) throw new DbError("not_found", `агент ${agentId} не найден`);
      if (a.archived_at !== null) throw new DbError("invalid", `агент ${agentId} в архиве`);
    }
    // ON CONFLICT, а не OR IGNORE: повтор пропускаем, а нарушение CHECK (агент без agent_id) — ошибка.
    db.prepare("INSERT INTO room_members (room_id, kind, agent_id, name, role, on_duty) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").run(
      m.room_id,
      m.kind,
      agentId,
      name,
      m.role,
      m.on_duty ? 1 : 0,
    );
    const r = db
      .prepare("SELECT * FROM room_members WHERE room_id = ? AND kind = ? AND COALESCE(agent_id, 0) = ? AND name = ? AND role = ?")
      .get(m.room_id, m.kind, agentId ?? 0, name, m.role) as Row;
    if (m.on_duty !== undefined && (Number(r.on_duty) === 1) !== m.on_duty) {
      db.prepare("UPDATE room_members SET on_duty = ? WHERE id = ?").run(m.on_duty ? 1 : 0, Number(r.id));
      r.on_duty = m.on_duty ? 1 : 0;
    }
    return toMember(r);
  });
}

export function listMembers(db: DatabaseSync, roomId: number): RoomMember[] {
  const rows = db.prepare("SELECT * FROM room_members WHERE room_id = ? ORDER BY id").all(roomId) as Row[];
  return rows.map(toMember);
}

/** Дежурство участника комнаты roomId; участник другой комнаты или несуществующий — undefined, ничего не меняется. */
export function setMemberDuty(db: DatabaseSync, roomId: number, memberId: number, onDuty: boolean): RoomMember | undefined {
  db.prepare("UPDATE room_members SET on_duty = ? WHERE id = ? AND room_id = ?").run(onDuty ? 1 : 0, memberId, roomId);
  const r = db.prepare("SELECT * FROM room_members WHERE id = ? AND room_id = ?").get(memberId, roomId) as Row | undefined;
  return r ? toMember(r) : undefined;
}

/** Убрать участника комнаты roomId; участник другой комнаты не удаляется (false). */
export function removeMember(db: DatabaseSync, roomId: number, memberId: number): boolean {
  return Number(db.prepare("DELETE FROM room_members WHERE id = ? AND room_id = ?").run(memberId, roomId).changes) > 0;
}
