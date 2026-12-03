import type { DatabaseSync } from "node:sqlite";
import { DateTimeSecSchema, MemberRoleSchema } from "@sheberhana/shared";
import type { MemberRole, RoomMember, RoomMessage } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { addSystemMessage, getTopic, listMembers } from "../db/rooms.ts";
import { DbError, withTx } from "../db/tx.ts";

// Дежурства в чате команды (docs/TEAM-CHAT.md, «Участники и роли», этап 4 «Команда»; SPR-46-SERVER-LEAD_ASSIGN).
// График на роль (room_duty): смена с from до to или недельная очередь. Дежурный сейчас — по графику; ручная отметка
// on_duty (SPR-43) — постоянное дежурство. Кого звать: дежурный по графику → постоянный дежурный → агент роли → владелец.
// Человек, которого позвали, не ответил в теме за срок роли (рабочие часы) — зовётся следующий, в теме «передано: …».

type Row = Record<string, unknown>;

/** Рабочий день: с WORK_START до WORK_END по местному времени, понедельник–пятница — как умолчание напоминаний (rooms/reminders-time.ts, пн–пт 9–19). */
export const WORK_START = 9;
export const WORK_END = 19;

/** Сколько рабочих часов человек-дежурный роли может молчать, прежде чем зовут следующего. */
export const ROLE_ANSWER_HOURS: Readonly<Record<MemberRole, number>> = {
  analyst: 4,
  lead: 8,
  techlead: 8,
  tester: 8,
  dev: 8,
  moderator: 8,
  owner: 8,
};

export interface DutyShift {
  id: number;
  room_id: number;
  role: MemberRole;
  member_id: number;
  from: string;
  /** null — без конца. */
  to: string | null;
  /** Смена в недельной очереди роли. */
  weekly: boolean;
  created: string;
}

/** Кого звать: участник комнаты (человек или агент) или владелец (его в room_members может не быть). */
export type DutyCandidate = { kind: "member"; member: RoomMember; why: "schedule" | "duty" | "agent" } | { kind: "owner" };

// ── время

function parseTime(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new DbError("invalid", `время не в формате YYYY-MM-DD HH:MM:SS: ${String(s).slice(0, 40)}`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;

function nextWorkStart(d: Date): Date {
  const n = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, WORK_START, 0, 0);
  while (isWeekend(n)) n.setDate(n.getDate() + 1);
  return n;
}

/** Время через hours рабочих часов от start (выходные и ночь не считаются). */
export function addWorkingHours(start: string, hours: number): string {
  let cur = parseTime(start);
  let left = Math.round(hours * 60);
  for (let guard = 0; guard < 10_000; guard++) {
    if (isWeekend(cur) || cur.getHours() >= WORK_END) {
      cur = nextWorkStart(cur);
      continue;
    }
    if (cur.getHours() < WORK_START) cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate(), WORK_START, 0, 0);
    const end = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate(), WORK_END, 0, 0);
    const avail = Math.floor((end.getTime() - cur.getTime()) / 60_000);
    if (left <= avail) return nowSecond(new Date(cur.getTime() + left * 60_000));
    left -= avail;
    cur = nextWorkStart(cur);
  }
  throw new Error("рабочие часы: слишком далеко");
}

/** Понедельник 00:00 недели, в которую попадает d. */
function mondayOf(d: Date): Date {
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return day;
}

/** Сколько полных недель (по понедельникам) от недели a до недели b. */
function weeksBetween(a: Date, b: Date): number {
  const days = Math.round((mondayOf(b).getTime() - mondayOf(a).getTime()) / 86_400_000);
  return Math.floor(days / 7);
}

// ── график

function toShift(r: Row): DutyShift {
  return {
    id: Number(r.id),
    room_id: Number(r.room_id),
    role: MemberRoleSchema.parse(r.role),
    member_id: Number(r.member_id),
    from: String(r.from_time),
    to: r.to_time === null ? null : String(r.to_time),
    weekly: Number(r.weekly) === 1,
    created: String(r.created),
  };
}

export function listDuty(db: DatabaseSync, roomId: number, role?: MemberRole): DutyShift[] {
  const rows = (
    role
      ? db.prepare("SELECT * FROM room_duty WHERE room_id = ? AND role = ? ORDER BY id").all(roomId, role)
      : db.prepare("SELECT * FROM room_duty WHERE room_id = ? ORDER BY role, id").all(roomId)
  ) as Row[];
  return rows.map(toShift);
}

export interface NewShift {
  room_id: number;
  role: MemberRole;
  member_id: number;
  from: string;
  to?: string | null;
  weekly?: boolean;
  time: string;
}

/** Ключ участника: человек — имя, агент — agent:<id>. */
export function memberKey(m: RoomMember): string {
  return m.kind === "agent" ? `agent:${m.agent_id}` : m.name;
}

/**
 * Смена в графике. Участник — из этой комнаты; дежурит в роли role, только если держит её
 * (запись участника с этой ролью; member_id сохраняется именно её).
 */
export function addShift(db: DatabaseSync, s: NewShift): DutyShift {
  if (!MemberRoleSchema.safeParse(s.role).success) throw new DbError("invalid", `неизвестная роль ${String(s.role).slice(0, 50)}`);
  for (const t of [s.from, s.to ?? null, s.time]) {
    if (t !== null && !DateTimeSecSchema.safeParse(t).success) throw new DbError("invalid", `время не в формате YYYY-MM-DD HH:MM:SS: ${String(t).slice(0, 40)}`);
  }
  if (s.to && s.to <= s.from) throw new DbError("invalid", "конец смены раньше начала");
  return withTx(db, () => {
    const members = listMembers(db, s.room_id);
    const m = members.find((x) => x.id === s.member_id);
    if (!m) throw new DbError("not_found", `участника ${s.member_id} нет в комнате`);
    const inRole = members.find((x) => x.role === s.role && memberKey(x) === memberKey(m));
    if (!inRole) throw new DbError("invalid", `${m.kind === "agent" ? memberKey(m) : m.name} не в роли ${s.role} в этой комнате`);
    const r = db
      .prepare("INSERT INTO room_duty (room_id, role, member_id, from_time, to_time, weekly, created) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(s.room_id, s.role, inRole.id, s.from, s.to ?? null, s.weekly ? 1 : 0, s.time);
    return toShift(db.prepare("SELECT * FROM room_duty WHERE id = ?").get(Number(r.lastInsertRowid)) as Row);
  });
}

export function removeShift(db: DatabaseSync, roomId: number, id: number): boolean {
  return Number(db.prepare("DELETE FROM room_duty WHERE id = ? AND room_id = ?").run(id, roomId).changes) > 0;
}

const active = (s: DutyShift, now: string) => s.from <= now && (s.to === null || now < s.to);

/**
 * Дежурный роли по графику на момент now: действующая разовая смена (самая поздняя по началу),
 * иначе недельная очередь — смены weekly по порядку id, неделя считается от недели самого раннего начала.
 */
export function scheduledMember(db: DatabaseSync, roomId: number, role: MemberRole, now: string): RoomMember | undefined {
  const members = new Map(listMembers(db, roomId).map((m) => [m.id, m]));
  const shifts = listDuty(db, roomId, role).filter((s) => members.has(s.member_id) && active(s, now));
  const fixed = shifts.filter((s) => !s.weekly).sort((a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : b.id - a.id));
  if (fixed.length > 0) return members.get(fixed[0]!.member_id);
  const queue = shifts.filter((s) => s.weekly);
  if (queue.length === 0) return undefined;
  const anchor = queue.map((s) => s.from).sort()[0]!;
  const week = weeksBetween(parseTime(anchor), parseTime(now));
  return members.get(queue[((week % queue.length) + queue.length) % queue.length]!.member_id);
}

/** Участники комнаты с дежурством на момент now: по графику или постоянным (ручная отметка). */
export function membersOnDuty(db: DatabaseSync, roomId: number, now: string): RoomMember[] {
  const roles = new Set(listMembers(db, roomId).map((m) => m.role));
  const scheduled = new Set<number>();
  for (const role of roles) {
    const m = scheduledMember(db, roomId, role, now);
    if (m) scheduled.add(m.id);
  }
  return listMembers(db, roomId).map((m) => ({ ...m, on_duty: m.on_duty || scheduled.has(m.id) }));
}

/** Кого звать в роли, по порядку: дежурный по графику → постоянные дежурные → агенты роли → владелец. */
export function dutyChain(db: DatabaseSync, roomId: number, role: MemberRole, now: string): DutyCandidate[] {
  const out: DutyCandidate[] = [];
  const seen = new Set<number>();
  const push = (m: RoomMember, why: "schedule" | "duty" | "agent") => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    out.push({ kind: "member", member: m, why });
  };
  const inRole = listMembers(db, roomId).filter((m) => m.role === role);
  const planned = scheduledMember(db, roomId, role, now);
  if (planned) push(planned, "schedule");
  for (const m of inRole) if (m.on_duty) push(m, "duty");
  for (const m of inRole) if (m.kind === "agent") push(m, "agent");
  out.push({ kind: "owner" });
  return out;
}

/** Подпись кандидата в сообщениях: человек — @Имя, агент — его ключ, владелец — @owner. */
export function candidateLabel(c: DutyCandidate): string {
  if (c.kind === "owner") return "владелец @owner";
  return c.member.kind === "agent" ? `агент ${memberKey(c.member)}` : `@${c.member.name}`;
}

// ── зов дежурного-человека и передача следующему

export interface DutyCall {
  id: number;
  room_id: number;
  topic_id: number | null;
  role: MemberRole;
  member_id: number | null;
  since: string;
  deadline: string;
  state: "waiting" | "answered" | "handed" | "cancelled";
}

function toCall(r: Row): DutyCall {
  return {
    id: Number(r.id),
    room_id: Number(r.room_id),
    topic_id: r.topic_id === null ? null : Number(r.topic_id),
    role: MemberRoleSchema.parse(r.role),
    member_id: r.member_id === null ? null : Number(r.member_id),
    since: String(r.since),
    deadline: String(r.deadline),
    state: String(r.state) as DutyCall["state"],
  };
}

export function listDutyCalls(db: DatabaseSync, roomId: number, topicId: number | null): DutyCall[] {
  return (db.prepare("SELECT * FROM room_duty_calls WHERE room_id = ? AND topic_id IS ? ORDER BY id").all(roomId, topicId) as Row[]).map(toCall);
}

/** Агента роли надо позвать (передача дошла до агента): вызывающий запускает его ход. */
export interface AgentHandoff {
  room_id: number;
  topic_id: number | null;
  role: MemberRole;
  agent_id: number;
  reason: string;
}

export interface DutyOutcome {
  /** Записанные системные сообщения. */
  messages: RoomMessage[];
  /** Ходы агентов, которые надо запустить. */
  agents: AgentHandoff[];
}

const empty = (): DutyOutcome => ({ messages: [], agents: [] });

function roleLabel(role: MemberRole): string {
  return `@${role}`;
}

/** Новый зов человека: запись waiting со сроком роли. */
function insertCall(db: DatabaseSync, c: { room_id: number; topic_id: number | null; role: MemberRole; member_id: number }, now: string): DutyCall {
  const deadline = addWorkingHours(now, ROLE_ANSWER_HOURS[c.role]);
  const r = db
    .prepare("INSERT INTO room_duty_calls (room_id, topic_id, role, member_id, since, deadline) VALUES (?, ?, ?, ?, ?, ?)")
    .run(c.room_id, c.topic_id, c.role, c.member_id, now, deadline);
  return toCall(db.prepare("SELECT * FROM room_duty_calls WHERE id = ?").get(Number(r.lastInsertRowid)) as Row);
}

/** Писал ли участник в тему (или общий чат) после since. */
function spokeSince(db: DatabaseSync, roomId: number, topicId: number | null, key: string, since: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM room_messages WHERE room_id = ? AND topic_id IS ? AND author = ? AND kind <> 'system' AND created >= ? LIMIT 1")
      .get(roomId, topicId, key, since) !== undefined
  );
}

/**
 * Зов роли в тему (повод — тот же, что у диспетчера агентов: @роль, новое обращение, эскалация).
 * Первый по правилу — человек: в тему «@Имя, вас зовут как дежурного …» и ожидание ответа до срока роли
 * (уже ждём этого же в теме — второй зов не нужен). Первый — агент: его зовёт диспетчер (постоянный дежурный),
 * а не дежурного агента — вызывающий (agents). Первый — владелец: ничего, он видит тему сам.
 */
export function callDuty(db: DatabaseSync, c: { room_id: number; topic_id: number | null; role: MemberRole; reason: string }, now: string): DutyOutcome {
  if (c.role === "owner") return empty();
  return withTx(db, () => {
    const out = empty();
    const first = dutyChain(db, c.room_id, c.role, now)[0]!;
    if (first.kind === "owner") return out;
    const m = first.member;
    if (m.kind === "agent") {
      if (!m.on_duty && m.agent_id !== null) out.agents.push({ room_id: c.room_id, topic_id: c.topic_id, role: c.role, agent_id: m.agent_id, reason: c.reason });
      return out;
    }
    const waiting = db
      .prepare("SELECT 1 FROM room_duty_calls WHERE room_id = ? AND topic_id IS ? AND role = ? AND state = 'waiting' LIMIT 1")
      .get(c.room_id, c.topic_id, c.role);
    if (waiting) return out;
    const call = insertCall(db, { room_id: c.room_id, topic_id: c.topic_id, role: c.role, member_id: m.id }, now);
    out.messages.push(
      addSystemMessage(db, {
        room_id: c.room_id,
        topic_id: c.topic_id,
        author_role: c.role,
        text: `@${m.name}, вас зовут как дежурного ${roleLabel(c.role)} (${c.reason}). Ответьте до ${call.deadline.slice(0, 16)} — иначе передадим следующему`,
        time: now,
      }),
    );
    return out;
  });
}

/** Сообщение участника: его ожидающие зовы в этой теме — отвечены. Возвращает число отвеченных. */
export function answerDuty(db: DatabaseSync, m: RoomMessage, now: string): number {
  if (m.author === "system" || m.kind === "system") return 0;
  const calls = (
    db.prepare("SELECT c.id, c.member_id FROM room_duty_calls c WHERE c.room_id = ? AND c.topic_id IS ? AND c.state = 'waiting'").all(m.room_id, m.topic_id) as Row[]
  ).filter((r) => {
    const mem = r.member_id === null ? undefined : listMembers(db, m.room_id).find((x) => x.id === Number(r.member_id));
    return mem !== undefined && memberKey(mem) === m.author;
  });
  for (const r of calls) db.prepare("UPDATE room_duty_calls SET state = 'answered', closed = ? WHERE id = ?").run(now, Number(r.id));
  return calls.length;
}

function closeCall(db: DatabaseSync, id: number, state: DutyCall["state"], now: string): void {
  db.prepare("UPDATE room_duty_calls SET state = ?, closed = ? WHERE id = ?").run(state, now, id);
}

/**
 * Срок вышел: позванный человек молчит — передаём следующему по правилу (кого в этой теме по роли ещё не звали).
 * В тему «передано: …». Следующий — человек: новый зов со своим сроком; агент — его ход (если он уже ответил после
 * зова — не повторяем); владелец — упоминание @owner. Ответил, но отметка не дошла — отвечено; тема закрыта — снято.
 */
export function checkDutyTimeouts(db: DatabaseSync, now: string): DutyOutcome {
  const out = empty();
  const due = (db.prepare("SELECT * FROM room_duty_calls WHERE state = 'waiting' AND deadline <= ? ORDER BY id").all(now) as Row[]).map(toCall);
  for (const call of due) {
    withTx(db, () => {
      const members = listMembers(db, call.room_id);
      const who = call.member_id === null ? undefined : members.find((m) => m.id === call.member_id);
      const topic = call.topic_id === null ? undefined : getTopic(db, call.topic_id);
      if (topic?.closed) return closeCall(db, call.id, "cancelled", now);
      if (who && spokeSince(db, call.room_id, call.topic_id, memberKey(who), call.since)) return closeCall(db, call.id, "answered", now);
      closeCall(db, call.id, "handed", now);
      const tried = new Set(listDutyCalls(db, call.room_id, call.topic_id).filter((c) => c.role === call.role && c.member_id !== null).map((c) => c.member_id!));
      const chain = dutyChain(db, call.room_id, call.role, now);
      const next = chain.find((c) => c.kind === "owner" || !tried.has(c.member.id))!;
      const silent = who ? who.name : "дежурный";
      const head = `передано: ${silent} не ответил(а) за ${ROLE_ANSWER_HOURS[call.role]} раб. ч (${roleLabel(call.role)}) → ${candidateLabel(next)}`;
      if (next.kind === "member" && next.member.kind === "human") {
        const fresh = insertCall(db, { room_id: call.room_id, topic_id: call.topic_id, role: call.role, member_id: next.member.id }, now);
        out.messages.push(
          addSystemMessage(db, { room_id: call.room_id, topic_id: call.topic_id, author_role: call.role, text: `${head}; ответьте до ${fresh.deadline.slice(0, 16)}`, time: now }),
        );
        return;
      }
      out.messages.push(addSystemMessage(db, { room_id: call.room_id, topic_id: call.topic_id, author_role: call.role, text: head, time: now }));
      if (next.kind === "member" && next.member.agent_id !== null && !spokeSince(db, call.room_id, call.topic_id, memberKey(next.member), call.since)) {
        out.agents.push({
          room_id: call.room_id,
          topic_id: call.topic_id,
          role: call.role,
          agent_id: next.member.agent_id,
          reason: `дежурный ${roleLabel(call.role)} не ответил — передано вам`,
        });
      }
    });
  }
  return out;
}

/** Текущее время для зовов по умолчанию. */
export const dutyNow = (): string => nowSecond();
