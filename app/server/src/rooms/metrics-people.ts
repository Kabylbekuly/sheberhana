import { ROOM_METRICS_TOP, parseMentions, topicCode } from "@sheberhana/shared";
import type { MemberKind, MemberRole, PersonMetrics, StatusTime, TopicStatus, WaitingFor, WaitingTopic } from "@sheberhana/shared";
import { clippedSeconds, durationStats, inRange, median, statusSpans } from "./metrics-calc.ts";
import type { Range } from "./metrics-calc.ts";
import { workSeconds } from "./metrics-load.ts";
import type { MTopic, MetricsData } from "./metrics-load.ts";
import { isFinalStatus } from "./status.ts";

// Метрики чата: где застревает (время по статусам, кто сейчас ждёт дольше всех) и вклад людей и агентов.
// Длительности — в рабочих часах комнаты (workSeconds).

export const kindOfKey = (key: string): MemberKind => (/^agent:/.test(key) ? "agent" : "human");

export function nameOf(data: MetricsData, key: string): string {
  return data.names.get(key) ?? key;
}

/** Отрезки статусов темы (до сейчас). */
export function spansOf(data: MetricsData, t: MTopic) {
  return statusSpans(t.created, t.status, data.log.get(t.id) ?? []);
}

/** Суммарное и медианное время по статусам внутри периода; закрывающие статусы не считаются. */
export function statusTimes(data: MetricsData, r: Range, now: string): StatusTime[] {
  const acc = new Map<string, { kind: MTopic["kind"]; status: string; perTopic: Map<number, number> }>();
  for (const t of data.topics) {
    for (const span of spansOf(data, t)) {
      if (isFinalStatus(t.kind, span.status)) continue;
      const s = clippedSeconds(span, r, now, (a, b) => workSeconds(data, a, b));
      if (s <= 0) continue;
      const k = `${t.kind}/${span.status}`;
      const a = acc.get(k) ?? { kind: t.kind, status: span.status, perTopic: new Map<number, number>() };
      a.perTopic.set(t.id, (a.perTopic.get(t.id) ?? 0) + s);
      acc.set(k, a);
    }
  }
  return [...acc.values()]
    .map((a) => {
      const values = [...a.perTopic.values()];
      const m = median(values);
      return {
        kind: a.kind,
        status: a.status as TopicStatus,
        topics: values.length,
        total_s: Math.round(values.reduce((x, y) => x + y, 0)),
        median_s: m === null ? null : Math.round(m),
      };
    })
    .sort((x, y) => y.total_s - x.total_s || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : x.status < y.status ? -1 : 1));
}

const role = (r: MemberRole, name: string): WaitingFor => ({ kind: "role", key: r, name });

/**
 * От кого ждёт открытая тема (docs/TEAM-CHAT.md, ход обращения и обсуждения):
 * сигнал — аналитик; разбор — ведущий (или аналитик); ждёт уточнений и перепроверка — автор; исправление — разработчик;
 * эскалация — лид; обсуждение — ведущий (или модератор), вывод — владелец; вопрос — лид, ответ принимает автор; решение — владелец.
 */
export function waitingFor(data: MetricsData, t: MTopic): WaitingFor {
  const person = (key: string): WaitingFor => ({ kind: kindOfKey(key) === "agent" ? "agent" : "person", key, name: nameOf(data, key) });
  switch (`${t.kind}/${t.status}`) {
    case "case/signal":
      return role("analyst", "аналитик");
    case "case/triage":
      return t.owner ? person(t.owner) : role("analyst", "аналитик");
    case "case/waiting":
    case "case/retest":
    case "question/answered":
      return person(t.author);
    case "case/fixing":
      return role("dev", "разработчик");
    case "case/escalated":
      return role("lead", "лид");
    case "discussion/open":
    case "discussion/ideas":
    case "discussion/converge":
      return t.owner ? person(t.owner) : role("moderator", "модератор");
    case "question/open":
      return t.owner ? person(t.owner) : role("lead", "лид");
    default:
      // вывод обсуждения, решение — принимает владелец
      return person("owner");
  }
}

/** Открытые темы, дольше всего стоящие в текущем статусе. */
export function longestWaiting(data: MetricsData, now: string): WaitingTopic[] {
  const out: WaitingTopic[] = [];
  for (const t of data.topics) {
    if (isFinalStatus(t.kind, t.status)) continue;
    const log = data.log.get(t.id) ?? [];
    const since = log.length > 0 ? log[log.length - 1]!.at : t.created;
    out.push({
      topic_id: t.id,
      num: t.num,
      code: topicCode(t),
      kind: t.kind,
      title: t.title,
      status: t.status as TopicStatus,
      since,
      waiting_s: Math.round(workSeconds(data, since, now)),
      waiting_for: waitingFor(data, t),
    });
  }
  return out.sort((a, b) => b.waiting_s - a.waiting_s || a.num - b.num).slice(0, ROOM_METRICS_TOP);
}

/** Время ответа на зов @роль: от сообщения с упоминанием до первого сообщения в теме участника с этой ролью. */
export function reactionTimes(data: MetricsData, r: Range): Map<string, number[]> {
  const byTopic = new Map<number, typeof data.messages>();
  for (const m of data.messages) {
    const list = byTopic.get(m.topic_id) ?? [];
    list.push(m);
    byTopic.set(m.topic_id, list);
  }
  const hasRole = (key: string, authorRole: string | null, wanted: MemberRole) =>
    authorRole === wanted || (data.members.get(key)?.roles.includes(wanted) ?? false);
  const out = new Map<string, number[]>();
  for (const list of byTopic.values()) {
    list.forEach((m, i) => {
      if (!inRange(m.created, r)) return;
      for (const wanted of parseMentions(m.text)) {
        const answer = list.slice(i + 1).find((x) => x.author !== m.author && hasRole(x.author, x.author_role, wanted));
        if (!answer) continue;
        const v = out.get(answer.author) ?? [];
        v.push(workSeconds(data, m.created, answer.created));
        out.set(answer.author, v);
      }
    });
  }
  return out;
}

/** Вклад каждого участника за период; withCost = false — расход null. */
export function peopleMetrics(data: MetricsData, r: Range, withCost: boolean): PersonMetrics[] {
  const people = new Map<string, Omit<PersonMetrics, "reaction"> & { reaction: number[] }>();
  const get = (key: string) => {
    let p = people.get(key);
    if (!p) {
      p = {
        key,
        name: nameOf(data, key),
        kind: data.members.get(key)?.kind ?? kindOfKey(key),
        roles: data.members.get(key)?.roles ?? [],
        signals: 0,
        triages: 0,
        retests_ok: 0,
        retests_fail: 0,
        reaction: [],
        human_tasks_closed: 0,
        cost: withCost ? 0 : null,
      };
      people.set(key, p);
    }
    return p;
  };
  for (const key of data.members.keys()) get(key);
  for (const t of data.topics) {
    if (t.kind !== "case") continue;
    if (inRange(t.created, r)) get(t.author).signals += 1;
    for (const e of data.log.get(t.id) ?? []) {
      if (!inRange(e.at, r) || e.who === "system") continue;
      if (e.from === "triage" && e.to !== "triage") get(e.who).triages += 1;
      if (e.from === "retest" && e.to === "closed") get(e.who).retests_ok += 1;
      if (e.from === "retest" && (e.to === "fixing" || e.to === "escalated")) get(e.who).retests_fail += 1;
    }
  }
  for (const [key, values] of reactionTimes(data, r)) get(key).reaction.push(...values);
  for (const d of data.humanDone) if (inRange(d.at, r)) get(d.who).human_tasks_closed += 1;
  if (withCost) {
    for (const run of data.runs) {
      if (run.agent_key === null || !inRange(run.started, r)) continue;
      const p = get(run.agent_key);
      p.cost = (p.cost ?? 0) + run.cost;
    }
  }
  return [...people.values()]
    .map((p) => ({ ...p, reaction: durationStats(p.reaction), cost: p.cost === null ? null : Math.round(p.cost * 1e6) / 1e6 }))
    .sort((a, b) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind === "human" ? -1 : 1));
}
