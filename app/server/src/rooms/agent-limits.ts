import type { DatabaseSync } from "node:sqlite";
import { parseMentions } from "@sheberhana/shared";
import type { MemberRole, Room } from "@sheberhana/shared";

// Потолки расхода агентов в чате команды и пауза роли после сбоев.
// Расход хода привязан к теме через room_messages.run_id: ответ агента или системное сообщение о сбое несут run_id.

type Row = Record<string, unknown>;

/** Начало системного сообщения о потолке (по нему же — не повторять за день). */
export const CAP_MARK = "потолок расхода";
/** Начало системного сообщения о лимите ответов агентов после человека. */
export const REPLIES_MARK = "лимит ответов";
/** Сколько сообщений агенты пишут подряд после последнего сообщения человека. */
export const AGENT_REPLIES_MAX = 10;
/** Сбой хода роли: «<Роль> не ответил: причина». */
export const FAIL_MARK = "не ответил:";
/** Роль на паузе в теме. */
export const PAUSE_MARK = "роль на паузе:";
/** Сколько сбоев подряд ставят роль на паузу в теме. */
export const FAILS_TO_PAUSE = 2;

/** Сколько потрачено на ходы агентов в теме (null — общий чат комнаты), $. */
export function topicSpent(db: DatabaseSync, roomId: number, topicId: number | null): number {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(u.cost_usd), 0) AS s FROM usage u
       WHERE u.run_id IN (SELECT DISTINCT run_id FROM room_messages WHERE room_id = ? AND topic_id IS ? AND run_id IS NOT NULL)`,
    )
    .get(roomId, topicId) as Row;
  return Number(r.s);
}

/** Сколько потрачено на ходы агентов в комнате за день day (YYYY-MM-DD, по началу запуска), $. */
export function daySpent(db: DatabaseSync, roomId: number, day: string): number {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(u.cost_usd), 0) AS s FROM usage u JOIN runs r ON r.id = u.run_id
       WHERE substr(r.started, 1, 10) = ?
         AND u.run_id IN (SELECT DISTINCT run_id FROM room_messages WHERE room_id = ? AND run_id IS NOT NULL)`,
    )
    .get(day, roomId) as Row;
  return Number(r.s);
}

export interface CapHit {
  which: "topic" | "day";
  spent: number;
  cap: number;
}

/**
 * Достигнут ли потолок: расход темы ≥ spend_cap_topic или расход комнаты за день ≥ spend_cap_day.
 * Потолок 0 — агенты в комнате молчат. Ход, начатый под потолком, может его превысить — останавливаются следующие.
 */
export function capHit(db: DatabaseSync, room: Room, topicId: number | null, day: string): CapHit | null {
  const t = topicSpent(db, room.id, topicId);
  if (t >= room.spend_cap_topic) return { which: "topic", spent: t, cap: room.spend_cap_topic };
  const d = daySpent(db, room.id, day);
  if (d >= room.spend_cap_day) return { which: "day", spent: d, cap: room.spend_cap_day };
  return null;
}

/** Было ли уже сегодня сообщение о потолке в этой теме (чтобы не писать его на каждый зов). */
export function capNoticed(db: DatabaseSync, roomId: number, topicId: number | null, day: string, cap?: number): boolean {
  // с потолком — только сообщение о нём же: поднятый и снова достигнутый потолок сообщается заново
  const mark = cap === undefined ? `${CAP_MARK}%` : `${CAP_MARK}%из $${cap.toFixed(2)}%`;
  return !!db
    .prepare(
      `SELECT 1 FROM room_messages WHERE room_id = ? AND topic_id IS ? AND author = 'system' AND kind = 'system'
       AND text LIKE ? AND substr(created, 1, 10) = ? LIMIT 1`,
    )
    .get(roomId, topicId, mark, day);
}

interface Msg {
  author: string;
  author_role: string | null;
  kind: string;
  text: string;
}

/** Сообщения темы от новых к старым (без лишних полей). */
function* newestFirst(db: DatabaseSync, roomId: number, topicId: number | null): Generator<Msg> {
  const it = db
    .prepare("SELECT author, author_role, kind, text FROM room_messages WHERE room_id = ? AND topic_id IS ? ORDER BY id DESC")
    .iterate(roomId, topicId) as Iterable<Row>;
  for (const r of it) {
    yield { author: String(r.author), author_role: r.author_role === null ? null : String(r.author_role), kind: String(r.kind), text: String(r.text) };
  }
}

const isSystem = (m: Msg) => m.author === "system" && m.kind === "system";
const isAgent = (m: Msg) => m.author.startsWith("agent:");

/** Сколько сбоев хода роли подряд в теме — с последнего её ответа или паузы. */
export function failStreak(db: DatabaseSync, roomId: number, topicId: number | null, role: MemberRole): number {
  let n = 0;
  for (const m of newestFirst(db, roomId, topicId)) {
    if (m.author_role !== role) continue;
    if (isAgent(m)) break;
    if (isSystem(m) && m.text.startsWith(PAUSE_MARK)) break;
    if (isSystem(m) && m.text.includes(FAIL_MARK)) n += 1;
  }
  return n;
}

/**
 * На паузе ли роль в теме: после её сообщения «роль на паузе» человек ещё не звал её через @роль.
 * Зов человека снимает паузу (следующий сбой снова считается с нуля — после её ответа или паузы).
 */
export function rolePaused(db: DatabaseSync, roomId: number, topicId: number | null, role: MemberRole): boolean {
  for (const m of newestFirst(db, roomId, topicId)) {
    if (!isSystem(m) && !isAgent(m) && parseMentions(m.text).includes(role)) return false;
    if (isSystem(m) && m.author_role === role && m.text.startsWith(PAUSE_MARK)) return true;
  }
  return false;
}

/** Сколько сообщений агентов в теме после последнего сообщения человека и было ли уже сообщение о лимите. */
export function repliesSinceHuman(db: DatabaseSync, roomId: number, topicId: number | null): { count: number; noticed: boolean } {
  let count = 0;
  let noticed = false;
  for (const m of newestFirst(db, roomId, topicId)) {
    if (isAgent(m)) count += 1;
    else if (isSystem(m)) {
      if (m.text.startsWith(REPLIES_MARK)) noticed = true;
    } else break;
  }
  return { count, noticed };
}
