import type { DatabaseSync } from "node:sqlite";
import { ROOM_METRICS_DEFAULT_DAYS, ROOM_METRICS_MAX_DAYS, ROOM_METRICS_TOP, RoomMetricsSchema, topicCode } from "@sheberhana/shared";
import type {
  CaseMetrics,
  CostMetrics,
  DiscussionMetrics,
  DiscussionParticipant,
  MemberKind,
  RoomMetrics,
  RoomMetricsQuery,
  TopicKind,
  TopicStatus,
} from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { DbError } from "../db/tx.ts";
import { durationStats, firstTo, fromMs, inRange, toMs } from "./metrics-calc.ts";
import type { Range } from "./metrics-calc.ts";
import { loadMetricsData, workSeconds } from "./metrics-load.ts";
import type { MTopic, MetricsData } from "./metrics-load.ts";
import { kindOfKey, longestWaiting, nameOf, peopleMetrics, statusTimes } from "./metrics-people.ts";

// Метрики чата команды (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47-SERVER-ROOM_METRICS): обращения, где застревает,
// обсуждения, цена, люди и агенты — за период и с прошлым периодом той же длины для главных чисел.
// Данные читает rooms/metrics-load.ts постоянным числом запросов; дальше счёт в памяти.
// Допущения: длительности — в рабочих часах комнаты, тех же, что у напоминаний (rooms/reminders-time.ts,
// по умолчанию пн–пт 9–19; SPR-50-SERVER-METRICS_WORK_HOURS), ответ отдаёт их в period.work_hours; событие относится к периоду по своему моменту
// (переход — по at истории статусов, закрытие — по topics.closed, расход — по началу запуска).

const DAY_MS = 86_400_000;

export interface MetricsPeriod {
  cur: Range;
  prev: Range;
  now: string;
}

/** Период из запроса: день — с полуночи, to-день — включительно; без from — ROOM_METRICS_DEFAULT_DAYS дней до to. */
export function resolvePeriod(q: RoomMetricsQuery, now: Date = new Date()): MetricsPeriod {
  const nowS = nowSecond(now);
  const toMsValue = q.to === undefined ? toMs(nowS) + 1000 : q.to.length === 10 ? toMs(q.to) + DAY_MS : toMs(q.to);
  const fromMsValue = q.from === undefined ? toMsValue - ROOM_METRICS_DEFAULT_DAYS * DAY_MS : toMs(q.from);
  if (!Number.isFinite(toMsValue) || !Number.isFinite(fromMsValue)) throw new DbError("invalid", "период: неверная дата");
  if (fromMsValue >= toMsValue) throw new DbError("invalid", "период: from должен быть раньше to");
  if (toMsValue - fromMsValue > ROOM_METRICS_MAX_DAYS * DAY_MS) throw new DbError("invalid", `период длиннее ${ROOM_METRICS_MAX_DAYS} дней`);
  const len = toMsValue - fromMsValue;
  return {
    cur: { from: fromMs(fromMsValue), to: fromMs(toMsValue) },
    prev: { from: fromMs(fromMsValue - len), to: fromMs(fromMsValue) },
    now: nowS,
  };
}

const isCase = (t: MTopic) => t.kind === "case";
const isDiscussion = (t: MTopic) => t.kind === "discussion";
/** Тема жила в периоде: открыта до его конца и не закрыта до начала. */
export const activeIn = (t: MTopic, r: Range) => t.created < r.to && (t.closed === null || t.closed >= r.from);
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function countBy<T>(items: readonly T[], key: (x: T) => string | null): Map<string | null, number> {
  const m = new Map<string | null, number>();
  for (const x of items) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return m;
}

/** Обращения за период r. */
export function caseMetrics(data: MetricsData, r: Range): CaseMetrics {
  const cases = data.topics.filter(isCase);
  const log = (t: MTopic) => data.log.get(t.id) ?? [];
  const closed = cases.filter((t) => inRange(t.closed, r));
  const closedBy = { fixed: 0, duplicate: 0, not_a_bug: 0 };
  for (const t of closed) {
    const last = [...log(t)].reverse().find((e) => e.to === "closed");
    if (data.duplicates.has(t.id)) closedBy.duplicate += 1;
    else if (last && (last.from === "triage" || last.from === "waiting")) closedBy.not_a_bug += 1;
    else closedBy.fixed += 1;
  }
  const reach = (to: string) =>
    cases.flatMap((t) => {
      const e = firstTo(log(t), to);
      return e && inRange(e.at, r) ? [workSeconds(data, t.created, e.at)] : [];
    });
  const open = cases.filter((t) => t.status !== "closed");
  const active = cases.filter((t) => activeIn(t, r));
  const returned = active.filter((t) => log(t).some((e) => e.from === "retest" && (e.to === "fixing" || e.to === "escalated") && inRange(e.at, r)));
  const escalated = active.filter((t) => log(t).some((e) => e.to === "escalated" && inRange(e.at, r)));
  const share = (n: number) => (active.length === 0 ? null : n / active.length);
  return {
    opened: cases.filter((t) => inRange(t.created, r)).length,
    closed: closed.length,
    closed_by: closedBy,
    open_now: {
      total: open.length,
      by_status: [...countBy(open, (t) => t.status)].map(([status, count]) => ({ status: status as TopicStatus, count })),
      by_severity: [...countBy(open, (t) => t.severity)].map(([severity, count]) => ({ severity, count })),
    },
    to_triage: durationStats(reach("triage")),
    to_task: durationStats(reach("fixing")),
    to_retest: durationStats(reach("retest")),
    to_closed: durationStats(closed.map((t) => workSeconds(data, t.created, t.closed!))),
    active: active.length,
    returns: returned.length,
    returns_share: share(returned.length),
    escalated: escalated.length,
    escalated_share: share(escalated.length),
    reopened: cases.filter((t) => t.reopened_from !== null && inRange(t.created, r)).length,
  };
}

/** Обсуждения за период r и участие людей и агентов. */
export function discussionMetrics(data: MetricsData, r: Range): DiscussionMetrics {
  const all = data.topics.filter(isDiscussion);
  const ids = new Set(all.map((t) => t.id));
  const log = (t: MTopic) => data.log.get(t.id) ?? [];
  const entries = all.flatMap((t) => log(t).filter((e) => inRange(e.at, r)));
  const opened = all.filter((t) => inRange(t.created, r));
  const openedIds = new Set(opened.map((t) => t.id));
  const conclusions = entries.filter((e) => e.to === "conclusion").length;
  const reworks = entries.filter((e) => e.from === "conclusion" && e.to === "ideas").length;

  const people = new Map<string, DiscussionParticipant>();
  const get = (key: string, kind?: MemberKind) => {
    let p = people.get(key);
    if (!p) {
      p = { key, name: nameOf(data, key), kind: kind ?? data.members.get(key)?.kind ?? kindOfKey(key), messages: 0, proposals: 0, votes: 0 };
      people.set(key, p);
    }
    return p;
  };
  for (const m of data.messages) if (ids.has(m.topic_id) && inRange(m.created, r)) get(m.author).messages += 1;
  for (const p of data.proposals) if (ids.has(p.topic_id) && inRange(p.created, r)) get(p.author).proposals += 1;
  for (const v of data.votes) if (ids.has(v.topic_id) && inRange(v.created, r)) get(v.voter, v.voter_kind).votes += 1;
  const participants = [...people.values()].sort((a, b) => b.messages + b.proposals + b.votes - (a.messages + a.proposals + a.votes) || (a.key < b.key ? -1 : 1));
  const byKind = (["human", "agent"] as const).map((kind) => {
    const of = participants.filter((p) => p.kind === kind);
    return { kind, messages: of.reduce((s, p) => s + p.messages, 0), proposals: of.reduce((s, p) => s + p.proposals, 0), votes: of.reduce((s, p) => s + p.votes, 0) };
  });
  return {
    opened: opened.length,
    accepted: entries.filter((e) => e.to === "accepted").length,
    dropped: entries.filter((e) => e.to === "dropped").length,
    to_conclusion: durationStats(
      all.flatMap((t) => {
        const e = firstTo(log(t), "conclusion");
        return e && inRange(e.at, r) ? [workSeconds(data, t.created, e.at)] : [];
      }),
    ),
    proposals_per_topic: opened.length === 0 ? null : data.proposals.filter((p) => openedIds.has(p.topic_id)).length / opened.length,
    rework_share: conclusions === 0 ? null : Math.min(1, reworks / conclusions),
    participants,
    by_kind: byKind,
  };
}

/** Расход по темам за всё время (для CSV) или за период r. */
export function topicCosts(data: MetricsData, r?: Range): Map<number, number> {
  const m = new Map<number, number>();
  for (const run of data.runs) {
    if (run.topic_id === null || (r && !inRange(run.started, r))) continue;
    m.set(run.topic_id, (m.get(run.topic_id) ?? 0) + run.cost);
  }
  return m;
}

export function costMetrics(data: MetricsData, r: Range): CostMetrics {
  const runs = data.runs.filter((x) => inRange(x.started, r));
  const sum = (xs: typeof runs) => round6(xs.reduce((s, x) => s + x.cost, 0));
  const byTopic = topicCosts(data, r);
  const topic = new Map(data.topics.map((t) => [t.id, t] as const));
  const byKind = new Map<TopicKind, number>();
  for (const [id, cost] of byTopic) {
    const t = topic.get(id);
    if (t) byKind.set(t.kind, (byKind.get(t.kind) ?? 0) + cost);
  }
  const top = [...byTopic]
    .filter(([id, cost]) => cost > 0 && topic.has(id))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, ROOM_METRICS_TOP)
    .map(([id, cost]) => {
      const t = topic.get(id)!;
      return { topic_id: id, code: topicCode(t), kind: t.kind, title: t.title, cost: round6(cost) };
    });
  return {
    total: sum(runs),
    chat: sum(runs.filter((x) => x.via === "chat")),
    tasks: sum(runs.filter((x) => x.via === "task")),
    by_kind: [...byKind].map(([kind, cost]) => ({ kind, cost: round6(cost) })),
    top,
  };
}

export interface MetricsOptions {
  query?: RoomMetricsQuery;
  now?: Date;
  /** Показывать доллары (только владельцу). */
  withCost: boolean;
}

/** Метрики комнаты roomId проекта projectId за период из запроса. */
export function roomMetrics(db: DatabaseSync, room: { id: number; project_id: number }, opts: MetricsOptions): RoomMetrics {
  const p = resolvePeriod(opts.query ?? {}, opts.now);
  const data = loadMetricsData(db, room.id, room.project_id, p.prev.from);
  return buildMetrics(data, p, opts.withCost);
}

export function buildMetrics(data: MetricsData, p: MetricsPeriod, withCost: boolean): RoomMetrics {
  const cases = caseMetrics(data, p.cur);
  const was = caseMetrics(data, p.prev);
  const disc = discussionMetrics(data, p.cur);
  const discWas = discussionMetrics(data, p.prev);
  const cost = withCost ? costMetrics(data, p.cur) : null;
  const cmp = (a: number | null, b: number | null) => ({ was: a, now: b });
  return RoomMetricsSchema.parse({
    period: { from: p.cur.from, to: p.cur.to, prev_from: p.prev.from, prev_to: p.prev.to, now: p.now,
      working_hours: true,
      work_hours: { start: data.hours.work_start, end: data.hours.work_end, days: data.hours.work_days },
    },
    headline: {
      cases_opened: cmp(was.opened, cases.opened),
      cases_closed: cmp(was.closed, cases.closed),
      close_mean_s: cmp(was.to_closed.mean_s, cases.to_closed.mean_s),
      close_median_s: cmp(was.to_closed.median_s, cases.to_closed.median_s),
      returns: cmp(was.returns, cases.returns),
      escalations: cmp(was.escalated, cases.escalated),
      discussions_opened: cmp(discWas.opened, disc.opened),
      discussions_accepted: cmp(discWas.accepted, disc.accepted),
      cost: cost ? cmp(costMetrics(data, p.prev).total, cost.total) : null,
    },
    cases,
    stuck: { by_status: statusTimes(data, p.cur, p.now), waiting: longestWaiting(data, p.now) },
    discussions: disc,
    cost,
    people: peopleMetrics(data, p.cur, withCost),
  });
}

