import type { DatabaseSync } from "node:sqlite";
import { AttentionKindSchema, OWNER_USER_ID, topicCode } from "@sheberhana/shared";
import type { AttentionItem, AttentionList, RoomWaitingKind, TopicKind } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getRoom } from "../db/rooms.ts";
import { CAP_MARK, capHit } from "./agent-limits.ts";
import { parseVerdictProposal } from "./agent-actions.ts";
import { isFinalStatus } from "./status.ts";

// «Ждёт меня» по чату команды (docs/TEAM-CHAT.md): один вид room_waiting, подвид — в поле room_waiting,
// ссылка на тему — room_link. Пункт держится, пока состояние в базе требует владельца, и пропадает после действия:
// retest — пока обращение владельца в retest; draft_task — пока задача обращения в draft; agent_proposal — пока
// обращение в разборе и после предложения агента никто из людей не ответил; escalated / conclusion — пока тема
// в этом статусе; spend_cap — пока сегодня было сообщение о потолке и потолок всё ещё достигнут.

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

const TEXT_MAX = 200;
const RANK = new Map(AttentionKindSchema.options.map((k, i) => [k, i]));

/** Ключи владельца в room_messages.author / topics.author: сайт, телефон, пользователь №1. */
export function isOwnerKey(key: string): boolean {
  const k = key.trim();
  return k === "owner" || k === "owner@phone" || k === `user:${OWNER_USER_ID}`;
}

const isAgentKey = (key: string) => key.startsWith("agent:");
const isHumanKey = (key: string) => key !== "system" && !isAgentKey(key);

/** Ссылка на тему (null — общий чат проекта). */
export function roomLink(projectId: number, topicNum: number | null): string {
  return topicNum === null ? `/p/${projectId}/chat` : `/p/${projectId}/room/${topicNum}`;
}

function clip(s: string, max = TEXT_MAX): string {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Время задачи бывает без секунд (YYYY-MM-DD HH:MM). */
const sec = (time: string) => (time.length === 16 ? `${time}:00` : time);

const money = (n: number) => `$${n.toFixed(2)}`;

interface TopicRow {
  project_id: number;
  project_name: string;
  room_id: number;
  id: number;
  num: number;
  kind: TopicKind;
  status: string;
  title: string;
  author: string;
  attempts: number;
  updated: string;
}

function topicRow(r: Row): TopicRow {
  return {
    project_id: Number(r.project_id),
    project_name: String(r.project_name),
    room_id: Number(r.room_id),
    id: Number(r.id),
    num: Number(r.num),
    kind: String(r.kind) as TopicKind,
    status: String(r.status),
    title: String(r.title),
    author: String(r.author),
    attempts: Number(r.attempts),
    updated: String(r.updated),
  };
}

const TOPICS_SQL = `
SELECT p.id AS project_id, p.name AS project_name, r.id AS room_id, t.id, t.num, t.kind, t.status, t.title, t.author, t.attempts, t.updated
FROM topics t
JOIN rooms r ON r.id = t.room_id
JOIN projects p ON p.id = r.project_id AND p.archived = 0
WHERE (?1 IS NULL OR p.id = ?1)
  AND ((t.kind = 'case' AND t.status IN ('triage', 'retest', 'escalated')) OR (t.kind = 'discussion' AND t.status = 'conclusion'))
ORDER BY p.id, t.num`;

const DRAFTS_SQL = `
SELECT p.id AS project_id, p.name AS project_name, r.id AS room_id, t.id, t.num, t.kind, t.status, t.title, t.author, t.attempts, t.updated,
  k.id AS task_id, k.title AS task_title, k.updated AS task_updated
FROM tasks k
JOIN topics t ON t.id = k.topic_id
JOIN rooms r ON r.id = t.room_id
JOIN projects p ON p.id = r.project_id AND p.archived = 0 AND p.id = k.project_id
WHERE k.status = 'draft' AND (?1 IS NULL OR p.id = ?1)
ORDER BY p.id, t.num, k.id`;

// Последнее за день сообщение о потолке в каждой теме (и в общем чате) комнаты.
const CAPS_SQL = `
SELECT p.id AS project_id, p.name AS project_name, m.room_id, m.topic_id, MAX(m.id) AS msg_id, MAX(m.created) AS created,
  t.num, t.kind, t.status, t.title
FROM room_messages m
JOIN rooms r ON r.id = m.room_id
JOIN projects p ON p.id = r.project_id AND p.archived = 0
LEFT JOIN topics t ON t.id = m.topic_id
WHERE m.author = 'system' AND m.kind = 'system' AND m.text LIKE ?2 AND substr(m.created, 1, 10) = ?3
  AND (?1 IS NULL OR p.id = ?1)
GROUP BY m.room_id, m.topic_id`;

function base(t: { project_id: number; project_name: string }, sub: RoomWaitingKind, num: number | null) {
  return {
    kind: "room_waiting" as const,
    project_id: t.project_id,
    project_name: t.project_name,
    room_waiting: sub,
    topic_num: num,
    room_link: roomLink(t.project_id, num),
  };
}

/** Последнее предложение агента «дубликат / не баг» в теме, если после него никто из людей не писал. */
function openProposal(db: DatabaseSync, t: TopicRow): { author: string; text: string; created: string } | null {
  const rows = db
    .prepare("SELECT author, text, created FROM room_messages WHERE room_id = ? AND topic_id = ? ORDER BY id DESC LIMIT 200")
    .all(t.room_id, t.id) as Row[];
  for (const r of rows) {
    const author = String(r.author);
    const text = String(r.text);
    if (parseVerdictProposal(text)) return { author, text, created: String(r.created) };
    // человек ответил после предложения (в т. ч. «Нет» на сайте) — предложение рассмотрено
    if (isHumanKey(author)) return null;
  }
  return null;
}

function proposalText(code: string, text: string): string {
  const v = parseVerdictProposal(text);
  if (!v) return `агент предлагает закрыть ${code}`;
  return v.verdict === "duplicate" ? `агент предлагает закрыть ${code} как дубликат №${v.of}` : `агент предлагает закрыть ${code} как «не баг»`;
}

/** Пункты room_waiting по всем неархивным проектам (или одному). */
export function listRoomAttention(db: DatabaseSync, opts: { project?: number; now?: Date } = {}): AttentionItem[] {
  const project: SqlValue = opts.project ?? null;
  const items: AttentionItem[] = [];

  for (const r of db.prepare(TOPICS_SQL).all(project) as Row[]) {
    const t = topicRow(r);
    const code = topicCode(t);
    const title = t.title;
    if (t.kind === "discussion") {
      items.push({ ...base(t, "conclusion", t.num), task_id: null, title, text: `вывод обсуждения ${code} ждёт «Принять» или «Доработать»`, time: t.updated, who: null });
    } else if (t.status === "retest") {
      if (!isOwnerKey(t.author)) continue;
      items.push({ ...base(t, "retest", t.num), task_id: null, title, text: `${code}: исправление влито — перепроверьте`, time: t.updated, who: null });
    } else if (t.status === "escalated") {
      const n = t.attempts > 0 ? ` после ${t.attempts} неудачных проверок` : "";
      items.push({ ...base(t, "escalated", t.num), task_id: null, title, text: `${code} эскалировано${n}: нужен разбор — поделить работу или назначить`, time: t.updated, who: null });
    } else if (t.status === "triage") {
      const p = openProposal(db, t);
      if (!p) continue;
      items.push({ ...base(t, "agent_proposal", t.num), task_id: null, title, text: proposalText(code, p.text), time: p.created, who: p.author });
    }
  }

  for (const r of db.prepare(DRAFTS_SQL).all(project) as Row[]) {
    const t = topicRow(r);
    const taskId = String(r.task_id);
    items.push({
      ...base(t, "draft_task", t.num),
      task_id: taskId,
      title: String(r.task_title),
      text: `черновик ${taskId} из ${topicCode(t)} ждёт «В работу»`,
      time: sec(String(r.task_updated)),
      who: null,
    });
  }

  const day = nowSecond(opts.now ?? new Date()).slice(0, 10);
  for (const r of db.prepare(CAPS_SQL).all(project, `${CAP_MARK}%`, day) as Row[]) {
    const topicId = r.topic_id === null ? null : Number(r.topic_id);
    const num = r.num === null ? null : Number(r.num);
    if (topicId !== null && (r.kind === null || isFinalStatus(String(r.kind) as TopicKind, String(r.status)))) continue;
    const room = getRoom(db, Number(r.room_id));
    if (!room) continue;
    const hit = capHit(db, room, topicId, day);
    if (!hit) continue;
    const where = num === null ? "в общем чате" : `в ${topicCode({ kind: String(r.kind) as TopicKind, num })}`;
    const what = hit.which === "topic" ? "потолок темы" : "дневной потолок комнаты";
    items.push({
      ...base({ project_id: Number(r.project_id), project_name: String(r.project_name) }, "spend_cap", num),
      task_id: null,
      title: r.title === null ? null : String(r.title),
      text: clip(`агенты молчат ${where}: ${what} ${money(hit.spent)} из ${money(hit.cap)} — поднимите потолок или ответьте сами`),
      time: String(r.created),
      who: null,
    });
  }

  items.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0) || a.project_id - b.project_id || (a.topic_num ?? 0) - (b.topic_num ?? 0));
  return items;
}

/**
 * Добавить пункты чата в готовый список «ждёт меня» (overview/attention.ts): по важности вида, как там;
 * порядок внутри вида сохраняется (сортировка устойчива).
 */
export function withRoomAttention(list: AttentionList, room: AttentionItem[]): AttentionList {
  if (room.length === 0) return list;
  const items = [...list.items, ...room].sort((a, b) => RANK.get(a.kind)! - RANK.get(b.kind)!);
  return { items };
}
