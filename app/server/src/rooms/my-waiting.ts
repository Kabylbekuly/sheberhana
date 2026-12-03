import type { DatabaseSync } from "node:sqlite";
import { MyReminderSchema, MyWaitingItemSchema, MyWaitingKindSchema, MyWaitingSchema, OWNER_USER_ID, parseMentions, topicCode } from "@sheberhana/shared";
import type { AttentionItem, MemberRole, MyReminder, MyWaiting, MyWaitingItem, MyWaitingKind, TopicKind } from "@sheberhana/shared";
import { memberProjectIds } from "../auth/permissions.ts";
import { parseTime } from "./reminders-time.ts";
import { listWaits, sentStage, waitText } from "./reminders.ts";
import type { Wait } from "./reminders.ts";
import { roomLink } from "./attention.ts";
import { isFinalStatus } from "./status.ts";
import { nowSecond } from "../core/time.ts";

// Личное «Ждёт меня» (SPR-46-SERVER-REMINDERS): для вошедшего человека — его перепроверки, его задачи, темы,
// где ждут его ответа (обращение ждёт автора, зов дежурного), упоминания его или его роли, выводы его тем —
// только в проектах, где он участник. Владельцу — его собственные ожидания, «ждёт меня» как на главной
// (передаёт маршрут) и всё чужое просроченное. Плюс последние напоминания человеку (уведомления на сайте).

// Схемы ответа — в общем пакете (shared/src/room-my-waiting.ts); здесь реэкспорт для прежних импортов.
export { MyWaitingKindSchema, MyWaitingItemSchema, MyReminderSchema, MyWaitingSchema };
export type { MyWaitingKind, MyWaitingItem, MyReminder, MyWaiting };

type Row = Record<string, unknown>;

const MENTION_DAYS = 7;
const KIND_TEXT: Record<Wait["kind"], string> = {
  signal: "сигнал без разбора",
  author: "ждёт вашего ответа",
  retest: "ждёт вашей перепроверки",
  task: "ваша задача",
  conclusion: "вывод ждёт «Принять»",
  due: "срок темы",
};

const nameOf = (db: DatabaseSync, id: number) =>
  String((db.prepare("SELECT name FROM users WHERE id = ?").get(id) as Row | undefined)?.name ?? `user:${id}`);

function waitItem(db: DatabaseSync, w: Wait, now: string, mine: boolean): MyWaitingItem {
  const text = mine ? `${w.code} «${w.title}»: ${KIND_TEXT[w.kind]}` : `просрочено: ${waitText(db, w, null)}`;
  return {
    kind: w.kind,
    project_id: w.project_id,
    project_name: w.project_name,
    topic_num: w.topic_num,
    task_id: w.task_id,
    title: w.title,
    text,
    since: w.since,
    deadline: w.first,
    overdue: now >= w.first,
    stage: sentStage(db, w),
    who: w.targets.map((u) => nameOf(db, u)),
    mine,
    link: w.link,
  };
}

/** Ключи, которыми человек подписан в комнате: user:<id>, имена его участников; у владельца — owner и телефон. */
function keysIn(db: DatabaseSync, userId: number, roomId: number): { keys: Set<string>; names: string[]; roles: Set<MemberRole> } {
  const rows = db.prepare("SELECT name, role FROM room_members WHERE room_id = ? AND kind = 'human' AND user_id = ?").all(roomId, userId) as Row[];
  const keys = new Set<string>([`user:${userId}`]);
  const names: string[] = [];
  const roles = new Set<MemberRole>();
  for (const r of rows) {
    keys.add(String(r.name));
    names.push(String(r.name));
    roles.add(String(r.role) as MemberRole);
  }
  const u = db.prepare("SELECT name, telegram_username FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (u) {
    names.push(String(u.name));
    if (typeof u.telegram_username === "string" && u.telegram_username !== "") names.push(u.telegram_username.replace(/^@/, ""));
  }
  if (userId === OWNER_USER_ID) {
    keys.add("owner");
    keys.add("owner@phone");
    roles.add("owner");
  }
  return { keys, names, roles };
}

const MENTIONS_SQL = `
SELECT p.id AS project_id, p.name AS project_name, r.id AS room_id, t.id AS topic_id, t.num, t.kind, t.status, t.title,
  m.id AS msg_id, m.author, m.text, m.created
FROM room_messages m
JOIN topics t ON t.id = m.topic_id
JOIN rooms r ON r.id = t.room_id
JOIN projects p ON p.id = r.project_id AND p.archived = 0
WHERE m.created >= ? AND m.kind <> 'system' AND m.author <> 'system' AND t.closed IS NULL AND m.text LIKE '%@%'
ORDER BY m.id DESC LIMIT 500`;

/** Упоминания человека (по имени, @username или его роли в комнате), на которые он ещё не ответил в теме. */
function mentions(db: DatabaseSync, userId: number, projects: Set<number> | null, now: string): MyWaitingItem[] {
  const from = parseTime(now)!;
  const since = nowSecond(new Date(from.getTime() - MENTION_DAYS * 86_400_000));
  const out: MyWaitingItem[] = [];
  const seenTopic = new Set<number>();
  for (const r of db.prepare(MENTIONS_SQL).all(since) as Row[]) {
    const pid = Number(r.project_id);
    if (projects && !projects.has(pid)) continue;
    const topicId = Number(r.topic_id);
    if (seenTopic.has(topicId)) continue;
    const kind = String(r.kind) as TopicKind;
    if (isFinalStatus(kind, String(r.status))) continue;
    const me = keysIn(db, userId, Number(r.room_id));
    if (me.keys.has(String(r.author))) continue;
    const text = String(r.text);
    const low = text.toLowerCase();
    const byName = me.names.some((n) => n !== "" && low.includes(`@${n.toLowerCase()}`));
    const byRole = parseMentions(text).some((role) => me.roles.has(role));
    if (!byName && !byRole) continue;
    // ответил после упоминания — снято
    const answered = db
      .prepare(`SELECT author FROM room_messages WHERE topic_id = ? AND id > ? AND kind <> 'system'`)
      .all(topicId, Number(r.msg_id))
      .some((x) => me.keys.has(String((x as Row).author)));
    seenTopic.add(topicId);
    if (answered) continue;
    const num = Number(r.num);
    const code = topicCode({ kind, num });
    const snippet = text.trim().replace(/\s+/g, " ");
    out.push({
      kind: "mention",
      project_id: pid,
      project_name: String(r.project_name),
      topic_num: num,
      task_id: null,
      title: String(r.title),
      text: `${code}: вас упомянули — ${snippet.length > 160 ? `${snippet.slice(0, 159)}…` : snippet}`,
      since: String(r.created),
      deadline: null,
      overdue: false,
      stage: 0,
      who: [],
      mine: true,
      link: roomLink(pid, num),
    });
  }
  return out;
}

const DUTY_SQL = `
SELECT p.id AS project_id, p.name AS project_name, t.num, t.kind, t.title, c.role, c.since
FROM room_duty_calls c
JOIN room_members mb ON mb.id = c.member_id AND mb.kind = 'human' AND mb.user_id = ?
JOIN rooms r ON r.id = c.room_id
JOIN projects p ON p.id = r.project_id AND p.archived = 0
LEFT JOIN topics t ON t.id = c.topic_id
WHERE c.state = 'waiting'
ORDER BY c.id`;

/** Зовы дежурного, ждущие ответа этого человека. */
function dutyCalls(db: DatabaseSync, userId: number, projects: Set<number> | null): MyWaitingItem[] {
  const out: MyWaitingItem[] = [];
  for (const r of db.prepare(DUTY_SQL).all(userId) as Row[]) {
    const pid = Number(r.project_id);
    if (projects && !projects.has(pid)) continue;
    const num = r.num === null ? null : Number(r.num);
    const where = num === null ? "общий чат" : topicCode({ kind: String(r.kind) as TopicKind, num });
    out.push({
      kind: "duty",
      project_id: pid,
      project_name: String(r.project_name),
      topic_num: num,
      task_id: null,
      title: r.title === null ? "Общий чат" : String(r.title),
      text: `${where}: вас позвали дежурным (@${String(r.role)}) — ответьте`,
      since: String(r.since),
      deadline: null,
      overdue: false,
      stage: 0,
      who: [],
      mine: true,
      link: roomLink(pid, num),
    });
  }
  return out;
}

export interface MyWaitingOptions {
  now?: string | undefined;
  /** Владельцу: «ждёт меня» главной (готовый список). */
  attention?: AttentionItem[] | undefined;
  reminders?: number | undefined;
}

/** Личное «Ждёт меня» человека userId. */
export function listMyWaiting(db: DatabaseSync, userId: number, opts: MyWaitingOptions = {}): MyWaiting {
  const now = opts.now ?? nowSecond();
  const owner = userId === OWNER_USER_ID;
  const projects = owner ? null : memberProjectIds(db, userId);
  const items: MyWaitingItem[] = [];
  for (const w of listWaits(db, now)) {
    if (projects && !projects.has(w.project_id)) continue;
    const mine = w.targets.includes(userId);
    if (mine) items.push(waitItem(db, w, now, true));
    else if (owner && now >= w.first) items.push(waitItem(db, w, now, false));
  }
  items.push(...dutyCalls(db, userId, projects), ...mentions(db, userId, projects, now));
  // сначала просроченные, затем по давности
  items.sort((a, b) => Number(b.overdue) - Number(a.overdue) || (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));

  const limit = opts.reminders ?? 50;
  const rows = db
    .prepare("SELECT id, project_id, stage, text, link, channel, sent, read FROM room_reminders WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .all(userId, limit) as Row[];
  const reminders = rows
    .filter((r) => !projects || projects.has(Number(r.project_id)))
    .map((r) =>
      MyReminderSchema.parse({
        id: Number(r.id),
        project_id: Number(r.project_id),
        stage: Number(r.stage),
        text: String(r.text),
        link: String(r.link),
        channel: String(r.channel),
        sent: String(r.sent),
        read: Number(r.read) === 1,
      }),
    );
  const unread = Number((db.prepare("SELECT COUNT(*) AS n FROM room_reminders WHERE user_id = ? AND read = 0").get(userId) as Row).n);
  return MyWaitingSchema.parse({
    user: { id: userId, name: nameOf(db, userId), owner },
    items,
    ...(owner && opts.attention ? { attention: opts.attention } : {}),
    reminders,
    unread,
  });
}

/** Отметить напоминания человека прочитанными (все или до id включительно); сколько отмечено. */
export function markRemindersRead(db: DatabaseSync, userId: number, upTo?: number): number {
  const r =
    upTo === undefined
      ? db.prepare("UPDATE room_reminders SET read = 1 WHERE user_id = ? AND read = 0").run(userId)
      : db.prepare("UPDATE room_reminders SET read = 1 WHERE user_id = ? AND read = 0 AND id <= ?").run(userId, upTo);
  return Number(r.changes);
}
