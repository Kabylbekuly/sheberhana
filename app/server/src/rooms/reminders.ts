import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID, topicCode } from "@sheberhana/shared";
import type { TopicKind } from "@sheberhana/shared";
import { messageView } from "../api/rooms.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getNotificationSettings } from "../db/notifications.ts";
import { getRoomTelegram } from "../db/rooms-telegram.ts";
import { addSystemMessage } from "../db/rooms.ts";
import { isQuietHours } from "../notify/notifier.ts";
import { roomLink } from "./attention.ts";
import { dutyChain } from "./duty.ts";
import { addWorkHours, dayHours, dueTime, getReminderSettings, parseTime, spanText } from "./reminders-time.ts";
import type { ReminderSettings } from "./reminders-time.ts";
import { isFinalStatus } from "./status.ts";
import { dmChatId, mentionOf } from "./telegram-dm.ts";
import type { DmSender } from "./telegram-dm.ts";

// Напоминания людям по срокам (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-REMINDERS).
// Ожидание (Wait) — то, что сейчас ждёт человека: сигнал без разбора, ответ автора, перепроверка, задача человека,
// «Принять» вывода обсуждения, явный срок темы. Начало ожидания (since) — последнее изменение темы (topics.updated)
// или последнее несистемное сообщение в ней; у задачи — tasks.updated. Изменилось — новое ожидание, счёт заново.
// Ступени: 1 — тому, от кого ждут, через срок; 2 — ему и лиду комнаты, ещё через тот же срок после первой;
// 3 — владельцу («Ждёт меня»), ещё через срок. Дальше повторов нет. Сроки — в рабочих часах комнаты.
// Каждая отправка сначала записывается в room_reminders (уникально по ожиданию, ступени и человеку), потом уходит:
// перезапуск сервиса не повторяет уже отправленное. В тихие часы уведомлений напоминания ждут их конца.
// Куда: в личку бота, если человек писал боту; иначе упоминанием в теме группы Telegram (если комната связана);
// всегда — на сайте (строка room_reminders видна в GET /api/me/waiting).

type Row = Record<string, unknown>;

export type WaitKind = "signal" | "author" | "retest" | "task" | "conclusion" | "due";

export interface Wait {
  key: string;
  kind: WaitKind;
  project_id: number;
  project_name: string;
  room_id: number;
  topic_id: number | null;
  topic_num: number | null;
  task_id: string | null;
  /** BUG-12 / T-3 / id задачи. */
  code: string;
  title: string;
  since: string;
  /** Срок первого напоминания. */
  first: string;
  /** Срок между ступенями, рабочих часов. */
  period: number;
  /** Явный срок (due), если от него считается первое напоминание. */
  due: string | null;
  /** От кого ждут: users.id. */
  targets: number[];
  link: string;
  settings: ReminderSettings;
}

export const isOwnerKeyRaw = (k: string) => k === "owner" || k === "owner@phone" || k === `user:${OWNER_USER_ID}`;

/** Человек (users.id) по ключу автора темы: владелец, user:<id>, участник-человек комнаты по имени; агент и system — null. */
export function userOfKey(db: DatabaseSync, roomId: number, key: string | null | undefined): number | null {
  const k = (key ?? "").trim();
  if (k === "" || k === "system" || k.startsWith("agent:")) return null;
  if (isOwnerKeyRaw(k)) return OWNER_USER_ID;
  const u = /^user:([1-9]\d*)$/.exec(k);
  if (u) return Number(u[1]);
  const r = db
    .prepare("SELECT user_id FROM room_members WHERE room_id = ? AND kind = 'human' AND name = ? AND user_id IS NOT NULL ORDER BY id LIMIT 1")
    .get(roomId, k) as Row | undefined;
  return r ? Number(r.user_id) : null;
}

/** Лиды комнаты — люди со входом. */
export function roomLeads(db: DatabaseSync, roomId: number): number[] {
  const rows = db
    .prepare("SELECT DISTINCT user_id FROM room_members WHERE room_id = ? AND kind = 'human' AND role = 'lead' AND user_id IS NOT NULL ORDER BY id")
    .all(roomId) as Row[];
  return rows.map((r) => Number(r.user_id));
}

const memberUser = (db: DatabaseSync, memberId: number): number | null => {
  const r = db.prepare("SELECT user_id FROM room_members WHERE id = ? AND kind = 'human'").get(memberId) as Row | undefined;
  return r && r.user_id !== null ? Number(r.user_id) : null;
};

/** Кто разбирает сигнал: люди из цепочки дежурных аналитиков; нет людей — лиды; нет и их — владелец. */
function signalTargets(db: DatabaseSync, roomId: number, now: string): number[] {
  const out: number[] = [];
  for (const c of dutyChain(db, roomId, "analyst", now)) {
    if (c.kind !== "member") continue;
    const u = memberUser(db, c.member.id);
    if (u !== null && !out.includes(u)) out.push(u);
  }
  if (out.length > 0) return out.slice(0, 1);
  const leads = roomLeads(db, roomId);
  return leads.length > 0 ? leads : [OWNER_USER_ID];
}

const one = (u: number | null) => (u === null ? [] : [u]);
const sec = (time: string) => (time.length === 16 ? `${time}:00` : time);

const TOPICS_SQL = `
SELECT p.id AS project_id, p.name AS project_name, r.id AS room_id, t.id, t.num, t.kind, t.status, t.title, t.author, t.owner, t.due, t.updated,
  (SELECT MAX(m.created) FROM room_messages m WHERE m.topic_id = t.id AND m.kind <> 'system' AND m.author <> 'system') AS last_msg
FROM topics t
JOIN rooms r ON r.id = t.room_id
JOIN projects p ON p.id = r.project_id AND p.archived = 0
WHERE t.closed IS NULL AND (?1 IS NULL OR p.id = ?1)
ORDER BY p.id, t.num`;

const TASKS_SQL = `
SELECT p.id AS project_id, p.name AS project_name, r.id AS room_id, k.id, k.title, k.assignee_user_id, k.updated,
  t.id AS topic_id, t.num AS topic_num, t.due AS topic_due
FROM tasks k
JOIN projects p ON p.id = k.project_id AND p.archived = 0
JOIN rooms r ON r.project_id = p.id
LEFT JOIN topics t ON t.id = k.topic_id
WHERE k.kind = 'human' AND k.assignee_user_id IS NOT NULL AND k.status IN ('new', 'work', 'hold') AND (?1 IS NULL OR p.id = ?1)
ORDER BY p.id, k.id`;

/** Все текущие ожидания по неархивным проектам (или одному), на момент now. */
export function listWaits(db: DatabaseSync, now: string, project: number | null = null): Wait[] {
  const out: Wait[] = [];
  const settingsOf = new Map<number, ReminderSettings>();
  const settings = (roomId: number) => {
    let s = settingsOf.get(roomId);
    if (!s) settingsOf.set(roomId, (s = getReminderSettings(db, roomId)));
    return s;
  };

  for (const r of db.prepare(TOPICS_SQL).all(project) as Row[]) {
    const kind = String(r.kind) as TopicKind;
    const status = String(r.status);
    if (isFinalStatus(kind, status)) continue;
    const roomId = Number(r.room_id);
    const s = settings(roomId);
    const day = dayHours(s);
    const updated = String(r.updated);
    const lastMsg = r.last_msg === null ? null : String(r.last_msg);
    const since = lastMsg !== null && lastMsg > updated ? lastMsg : updated;
    const author = userOfKey(db, roomId, String(r.author));
    const owner = userOfKey(db, roomId, r.owner === null ? null : String(r.owner)) ?? author;
    let w: { kind: WaitKind; period: number; targets: number[] } | null = null;
    if (kind === "case" && status === "signal") w = { kind: "signal", period: s.signal_hours, targets: signalTargets(db, roomId, now) };
    else if (kind === "case" && status === "waiting") w = { kind: "author", period: s.author_days * day, targets: one(author) };
    else if (kind === "case" && status === "retest") w = { kind: "retest", period: s.retest_days * day, targets: one(author) };
    else if (kind === "discussion" && status === "conclusion") w = { kind: "conclusion", period: s.conclusion_days * day, targets: one(owner) };
    const due = dueTime(s, r.due === null ? null : String(r.due));
    if (!w && due) w = { kind: "due", period: day, targets: one(owner) };
    if (!w) continue;
    const num = Number(r.num);
    out.push({
      key: `topic:${Number(r.id)}:${status}`,
      kind: w.kind,
      project_id: Number(r.project_id),
      project_name: String(r.project_name),
      room_id: roomId,
      topic_id: Number(r.id),
      topic_num: num,
      task_id: null,
      code: topicCode({ kind, num }),
      title: String(r.title),
      since,
      first: due ?? addWorkHours(s, since, w.period),
      period: w.period,
      due,
      targets: w.targets,
      link: roomLink(Number(r.project_id), num),
      settings: s,
    });
  }

  for (const r of db.prepare(TASKS_SQL).all(project) as Row[]) {
    const roomId = Number(r.room_id);
    const s = settings(roomId);
    const since = sec(String(r.updated));
    const due = dueTime(s, r.topic_due === null ? null : String(r.topic_due));
    const period = s.task_days * dayHours(s);
    out.push({
      key: `task:${Number(r.project_id)}:${String(r.id)}`,
      kind: "task",
      project_id: Number(r.project_id),
      project_name: String(r.project_name),
      room_id: roomId,
      topic_id: r.topic_id === null ? null : Number(r.topic_id),
      topic_num: r.topic_num === null ? null : Number(r.topic_num),
      task_id: String(r.id),
      code: String(r.id),
      title: String(r.title),
      since,
      first: due ?? addWorkHours(s, since, period),
      period,
      due,
      targets: [Number(r.assignee_user_id)],
      link: `/p/${Number(r.project_id)}/tasks/${String(r.id)}`,
      settings: s,
    });
  }
  return out;
}

const userName = (db: DatabaseSync, id: number) =>
  String((db.prepare("SELECT name FROM users WHERE id = ?").get(id) as Row | undefined)?.name ?? `user:${id}`);

/** Текст ожидания: «BUG-12 ждёт перепроверки у Айгерим 2 дня». */
export function waitText(db: DatabaseSync, w: Wait, elapsed: number | null): string {
  const who = w.targets.map((u) => userName(db, u)).join(", ") || "владельца";
  const span = elapsed === null ? "" : ` ${spanText(elapsed, w.settings)}`;
  const t = `«${w.title}»`;
  switch (w.kind) {
    case "signal":
      return `${w.code} ${t}: сигнал без разбора${span}`;
    case "author":
      return `${w.code} ${t} ждёт ответа автора (${who})${span}`;
    case "retest":
      return `${w.code} ${t} ждёт перепроверки у ${who}${span}`;
    case "conclusion":
      return `вывод ${w.code} ${t} ждёт «Принять» у ${who}${span}`;
    case "task":
      return w.due ? `задача ${w.code} ${t} у ${who}: срок ${w.due.slice(0, 16)}` : `задача ${w.code} ${t} у ${who} не закрыта${span}`;
    case "due":
      return `${w.code} ${t}: срок ${w.due?.slice(0, 16) ?? ""} (ждёт ${who})`;
  }
}

const STAGE_PREFIX = ["", "Напоминание", "Второе напоминание", "Без ответа после двух напоминаний"] as const;

export interface SentReminder {
  wait_key: string;
  since: string;
  stage: number;
  user_id: number;
  channel: "dm" | "group" | "site";
  text: string;
  sent: string;
}

function sentAt(db: DatabaseSync, w: Wait, stage: number): string | null {
  const r = db.prepare("SELECT MIN(sent) AS sent FROM room_reminders WHERE wait_key = ? AND since = ? AND stage = ?").get(w.key, w.since, stage) as Row | undefined;
  return r && r.sent !== null && r.sent !== undefined ? String(r.sent) : null;
}

/** Срок ступени stage (1–3) или null, если предыдущая ещё не отправлена. */
export function stageDue(db: DatabaseSync, w: Wait, stage: number): string | null {
  if (stage === 1) return w.first;
  const prev = sentAt(db, w, stage - 1);
  return prev === null ? null : addWorkHours(w.settings, prev, w.period);
}

/** Сколько ступеней уже отправлено по ожиданию (0–3). */
export function sentStage(db: DatabaseSync, w: Wait): number {
  const r = db.prepare("SELECT MAX(stage) AS s FROM room_reminders WHERE wait_key = ? AND since = ?").get(w.key, w.since) as Row | undefined;
  return r && r.s !== null && r.s !== undefined ? Number(r.s) : 0;
}

export interface RemindersOptions {
  db: DatabaseSync;
  bus?: EventBus | undefined;
  dm?: DmSender | undefined;
  log?: ((msg: string) => void) | undefined;
}

export interface Reminders {
  /** Проверить сроки и отправить то, что пора; возвращает записанные отправки. */
  tick(now: string): SentReminder[];
}

export function createReminders(opts: RemindersOptions): Reminders {
  const { db } = opts;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO room_reminders (project_id, wait_key, since, stage, user_id, text, link, channel, sent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const send = (w: Wait, stage: number, now: string): SentReminder[] => {
    const recipients = stage === 1 ? [...w.targets] : stage === 2 ? [...w.targets, ...roomLeads(db, w.room_id)] : [OWNER_USER_ID];
    if (recipients.length === 0) recipients.push(OWNER_USER_ID);
    const uniq = [...new Set(recipients)];
    const elapsed = w.due ? null : w.period * stage;
    const body = `${STAGE_PREFIX[stage]}: ${waitText(db, w, elapsed)}`;
    const group = w.topic_id !== null && getRoomTelegram(db, w.room_id)?.chat_id != null;
    const out: SentReminder[] = [];
    const mention: number[] = [];
    const dms: { user: number; text: string }[] = [];
    for (const u of uniq) {
      const channel: SentReminder["channel"] =
        u !== OWNER_USER_ID && opts.dm && dmChatId(db, u) !== null ? "dm" : u !== OWNER_USER_ID && group ? "group" : "site";
      const res = insert.run(w.project_id, w.key, w.since, stage, u, body, w.link, channel, now);
      if (Number(res.changes) === 0) continue; // уже отправлено (например, до перезапуска)
      out.push({ wait_key: w.key, since: w.since, stage, user_id: u, channel, text: body, sent: now });
      if (channel === "dm") dms.push({ user: u, text: `${body}\n${w.link}` });
      else if (channel === "group") mention.push(u);
    }
    for (const d of dms) {
      if (!opts.dm?.send(d.user, d.text)) opts.log?.(`напоминание user:${d.user}: личка недоступна, осталось на сайте`);
    }
    if (mention.length > 0 && w.topic_id !== null) {
      const text = `${mention.map((u) => mentionOf(db, u)).join(", ")} — ${body}`;
      try {
        const m = addSystemMessage(db, { room_id: w.room_id, topic_id: w.topic_id, author_role: "напоминание", text, time: now });
        opts.bus?.emit({ type: "room.message", project_id: w.project_id, room_id: w.room_id, topic_num: w.topic_num, message: messageView(m) });
      } catch (e) {
        opts.log?.(`напоминание в тему ${w.code}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  };

  return {
    tick(now) {
      const at = parseTime(now);
      if (!at) throw new Error(`время не в формате YYYY-MM-DD HH:MM:SS: ${now.slice(0, 40)}`);
      // тихие часы уведомлений: ничего не шлём, сроки дождутся их конца
      if (isQuietHours(getNotificationSettings(db).quiet_hours, at)) return [];
      const out: SentReminder[] = [];
      for (const w of listWaits(db, now)) {
        const done = sentStage(db, w);
        if (done >= 3) continue; // повторов больше нет, пока тема не изменится
        const due = stageDue(db, w, done + 1);
        if (due === null || now < due) continue;
        try {
          out.push(...send(w, done + 1, now));
        } catch (e) {
          opts.log?.(`напоминание ${w.code}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return out;
    },
  };
}

export const remindersNow = (): string => nowSecond();
