import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID, topicCode } from "@sheberhana/shared";
import type { PersonMetrics, RoomMetrics, TopicKind, TopicStatus } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { roomLink, listRoomAttention } from "./attention.ts";
import { parseConclusion } from "./discussion-actions.ts";
import { fromMs, toMs } from "./metrics-calc.ts";
import { roomMetrics } from "./metrics.ts";
import { listWaits, waitText } from "./reminders.ts";
import { topicLink } from "./telegram-bridge-commands.ts";
import { topicTelegram } from "./telegram-bridge-db.ts";

// Тексты сводок чата команды (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47-SERVER-ROOM_DIGEST) — по шаблону, без модели.
// Числа — из метрик (rooms/metrics.ts), списки тем — короткими запросами. Текст — Markdown чата: в группу Telegram
// он уходит через renderChunks (rooms/telegram-format.ts), владельцу и в preview — как есть.
//  - Утро владельцу: что пришло за сутки, что закрыто, что ждёт его самого, топ-3 застрявших темы, расход за сутки.
//  - Неделя в группу: обращения, медиана «сигнал → закрыто» против прошлой недели, возвраты, эскалации, принятые
//    выводы обсуждений, кто больше всех помог (люди отдельно от агентов). Без долларов: группу читают не только владелец.

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
/** Сколько тем показывать в списке «новое», «закрыто», «ждёт вас», «принято». */
export const DIGEST_LIST_MAX = 8;
const STUCK_TOP = 3;
const HELPERS_TOP = 3;
const LINE_MAX = 200;

export interface DigestRoom {
  id: number;
  project_id: number;
  project_name: string;
}

export interface DigestTextOptions {
  /** Адрес сайта (SHEBERHANA_SITE_URL) для ссылок на темы; нет — путь на сайте текстом. */
  siteUrl?: string | null | undefined;
}

const STATUS_TEXT: Record<TopicStatus, string> = {
  signal: "сигнал",
  triage: "разбор",
  waiting: "ждёт автора",
  fixing: "исправление",
  retest: "перепроверка",
  escalated: "эскалация",
  closed: "закрыто",
  open: "открыто",
  ideas: "идеи",
  converge: "сведение",
  conclusion: "вывод",
  answered: "отвечено",
  accepted: "принято",
  dropped: "отложено",
};

const KIND_TEXT: Record<TopicKind, string> = { case: "обращение", discussion: "обсуждение", question: "вопрос", decision: "решение" };

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

const day = (s: string) => {
  const d = new Date(toMs(s));
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
};

const oneLine = (s: string, max = LINE_MAX) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Название темы в подписи ссылки: без квадратных скобок, чтобы не сломать разметку. */
const label = (s: string) => oneLine(s, 80).replace(/[[\]]/g, "");

/** Длительность словами: «45 мин», «6 ч», «2 дн». */
export function spanWords(seconds: number | null): string {
  if (seconds === null) return "—";
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} мин`;
  const h = seconds / 3600;
  if (h < 48) return `${Math.round(h)} ч`;
  return `${Math.round(h / 24)} дн`;
}

export const money = (v: number) => `$${v.toFixed(2)}`;

/** Ссылка на тему: на сайт и, если тема связана с форумом группы, на тему Telegram. */
function topicRef(db: DatabaseSync, room: DigestRoom, t: { id: number; kind: TopicKind; num: number; title: string }, o: DigestTextOptions): string {
  const name = `${topicCode(t)} · ${label(t.title)}`;
  const path = roomLink(room.project_id, t.num);
  const site = o.siteUrl ? `${o.siteUrl.replace(/\/+$/, "")}${path}` : null;
  const map = topicTelegram(db, t.id);
  const tg = map ? topicLink(map.chat_id, map.thread) : null;
  const main = site ? `[${name}](${site})` : `${name} (${path})`;
  return tg ? `${main} · [в Telegram](${tg})` : main;
}

interface TopicLite {
  id: number;
  kind: TopicKind;
  num: number;
  title: string;
  status: TopicStatus;
  conclusion: string | null;
}

const lite = (r: Row): TopicLite => ({
  id: Number(r.id),
  kind: String(r.kind) as TopicKind,
  num: Number(r.num),
  title: String(r.title),
  status: String(r.status) as TopicStatus,
  conclusion: r.conclusion === null || r.conclusion === undefined ? null : String(r.conclusion),
});

const COLS = "t.id, t.kind, t.num, t.title, t.status, t.conclusion";

function topicsCreated(db: DatabaseSync, roomId: number, from: string, to: string): TopicLite[] {
  return (db.prepare(`SELECT ${COLS} FROM topics t WHERE t.room_id = ? AND t.created >= ? AND t.created < ? ORDER BY t.num`).all(roomId, from, to) as Row[]).map(lite);
}

function topicsClosed(db: DatabaseSync, roomId: number, from: string, to: string): TopicLite[] {
  return (db.prepare(`SELECT ${COLS} FROM topics t WHERE t.room_id = ? AND t.closed >= ? AND t.closed < ? ORDER BY t.closed, t.num`).all(roomId, from, to) as Row[]).map(lite);
}

/** Обсуждения, принятые в периоде (переход в accepted по истории статусов). */
function acceptedDiscussions(db: DatabaseSync, roomId: number, from: string, to: string): TopicLite[] {
  const rows = db
    .prepare(
      `SELECT ${COLS} FROM topics t
       WHERE t.room_id = ? AND t.kind = 'discussion'
         AND EXISTS (SELECT 1 FROM topic_status_log l WHERE l.topic_id = t.id AND l.to_status = 'accepted' AND l.at >= ? AND l.at < ?)
       ORDER BY t.num`,
    )
    .all(roomId, from, to) as Row[];
  return rows.map(lite);
}

function list<T>(items: readonly T[], line: (x: T) => string): string[] {
  const out = items.slice(0, DIGEST_LIST_MAX).map((x) => `- ${line(x)}`);
  if (items.length > DIGEST_LIST_MAX) out.push(`- и ещё ${items.length - DIGEST_LIST_MAX}`);
  return out;
}

/** Утренняя сводка владельцу за сутки до now. */
export function ownerDigestText(db: DatabaseSync, room: DigestRoom, now: Date, o: DigestTextOptions = {}): string {
  const to = nowSecond(now);
  const from = fromMs(now.getTime() - DAY_MS);
  const m = roomMetrics(db, { id: room.id, project_id: room.project_id }, { query: { from, to }, now, withCost: true });
  const created = topicsCreated(db, room.id, from, to);
  const closed = topicsClosed(db, room.id, from, to);
  const out: string[] = [`**Утро · ${oneLine(room.project_name, 80)}** — ${day(to)}`];

  if (created.length === 0 && closed.length === 0) {
    out.push("За сутки в чате тихо: новых тем нет, ничего не закрыто.");
  } else {
    const signals = created.filter((t) => t.kind === "case").length;
    const rest = created.length - signals;
    out.push(`За сутки: новых ${created.length} (сигналов ${signals}, других тем ${rest}), закрыто ${closed.length}.`);
    if (created.length > 0) out.push("", "**Новое:**", ...list(created, (t) => `${topicRef(db, room, t, o)} — ${KIND_TEXT[t.kind]}, ${STATUS_TEXT[t.status]}`));
    if (closed.length > 0) out.push("", "**Закрыто:**", ...list(closed, (t) => `${topicRef(db, room, t, o)} — ${STATUS_TEXT[t.status]}`));
  }

  // что ждёт самого владельца: «ждёт меня» чата и сроки, где ждут его
  const mine: string[] = [];
  const seen = new Set<number>();
  for (const a of listRoomAttention(db, { project: room.project_id, now })) {
    const num = typeof a.topic_num === "number" ? a.topic_num : null;
    if (num !== null) seen.add(num);
    mine.push(oneLine(a.text));
  }
  for (const w of listWaits(db, to, room.project_id)) {
    if (w.room_id !== room.id || !w.targets.includes(OWNER_USER_ID)) continue;
    if (w.topic_num !== null && seen.has(w.topic_num)) continue;
    mine.push(oneLine(waitText(db, w, null)));
  }
  out.push("", mine.length > 0 ? "**Ждёт вас:**" : "Вас ничего не ждёт.");
  if (mine.length > 0) out.push(...list(mine, (x) => x));

  const stuck = m.stuck.waiting.slice(0, STUCK_TOP);
  if (stuck.length > 0) {
    out.push("", "**Дольше всего ждут:**");
    for (const w of stuck) {
      out.push(`- ${topicRef(db, room, { id: w.topic_id, kind: w.kind, num: w.num, title: w.title }, o)} — ${spanWords(w.waiting_s)} в «${STATUS_TEXT[w.status]}», ждём ${w.waiting_for.name}`);
    }
  }

  const c = m.cost;
  if (c) out.push("", `Расход чата за сутки: ${money(c.total)} (ходы агентов в чате ${money(c.chat)}, задачи тем ${money(c.tasks)}).`);
  return out.join("\n");
}

const helpScore = (p: PersonMetrics) => p.triages + p.retests_ok + p.retests_fail;

function helpers(people: readonly PersonMetrics[], kind: "human" | "agent"): string | null {
  const top = people
    .filter((p) => p.kind === kind && helpScore(p) > 0)
    .sort((a, b) => helpScore(b) - helpScore(a) || (a.name < b.name ? -1 : 1))
    .slice(0, HELPERS_TOP);
  if (top.length === 0) return null;
  return top.map((p) => `${oneLine(p.name, 60)} (разборов ${p.triages}, перепроверок ${p.retests_ok + p.retests_fail})`).join(", ");
}

const vsWas = (was: number | null) => (was === null ? "на прошлой неделе закрытых не было" : `прошлая неделя ${spanWords(was)}`);

/** Недельная сводка в группу за 7 дней до now. Без долларов. */
export function groupDigestText(db: DatabaseSync, room: DigestRoom, now: Date, o: DigestTextOptions = {}): string {
  const to = nowSecond(now);
  const from = fromMs(now.getTime() - 7 * DAY_MS);
  const m: RoomMetrics = roomMetrics(db, { id: room.id, project_id: room.project_id }, { query: { from, to }, now, withCost: false });
  const accepted = acceptedDiscussions(db, room.id, from, to);
  const head = `**Неделя в чате · ${oneLine(room.project_name, 80)}** — ${day(from)} – ${day(fromMs(now.getTime() - 1000))}`;
  const c = m.cases;
  const d = m.discussions;
  const empty = c.opened === 0 && c.closed === 0 && c.active === 0 && d.opened === 0 && accepted.length === 0 && d.dropped === 0;
  if (empty) return `${head}\nЗа неделю тем не было.`;

  const out: string[] = [head];
  const by = c.closed_by;
  const how = c.closed > 0 ? ` (исправлено ${by.fixed}, дубликатов ${by.duplicate}, не баг ${by.not_a_bug})` : "";
  out.push(`Обращения: открыто ${c.opened}, закрыто ${c.closed}${how}; сейчас открыто ${c.open_now.total}.`);
  const med = m.headline.close_median_s;
  if (med.now !== null) out.push(`Сигнал → закрыто: медиана ${spanWords(med.now)} (${vsWas(med.was)}).`);
  out.push(`Возвраты с перепроверки: ${c.returns} · эскалации: ${c.escalated}.`);
  if (d.opened > 0 || accepted.length > 0 || d.dropped > 0) {
    out.push(`Обсуждения: открыто ${d.opened}, принято ${accepted.length}, отложено ${d.dropped}.`);
  }
  if (accepted.length > 0) {
    out.push("", "**Приняты выводы:**");
    out.push(
      ...list(accepted, (t) => {
        const decided = t.conclusion ? oneLine(parseConclusion(t.conclusion).decided.split("\n")[0] ?? "") : "";
        return decided ? `${topicRef(db, room, t, o)} — решили: ${decided}` : topicRef(db, room, t, o);
      }),
    );
  }
  const humans = helpers(m.people, "human");
  const agents = helpers(m.people, "agent");
  if (humans || agents) {
    out.push("", "**Больше всех помогли:**");
    if (humans) out.push(`- люди: ${humans}`);
    if (agents) out.push(`- агенты: ${agents}`);
  }
  return out.join("\n");
}
