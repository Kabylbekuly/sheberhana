import type { DatabaseSync } from "node:sqlite";
import { OWNER_USER_ID } from "@sheberhana/shared";
import type { MemberKind, MemberRole, TopicKind } from "@sheberhana/shared";
import type { LogEntry } from "./metrics-calc.ts";
import { getReminderSettings, workSecondsBetween } from "./reminders-time.ts";
import type { ReminderSettings } from "./reminders-time.ts";

// Данные для метрик чата (rooms/metrics.ts): постоянное число запросов на комнату — без запроса на тему.
// Темы, история статусов, связи-дубликаты и расход — за всё время (их немного, а цена темы — за всю её жизнь);
// сообщения, предложения, голоса и закрытые задачи людей — с начала прошлого периода.

type Row = Record<string, unknown>;

const str = (v: unknown) => String(v);
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));

export interface MTopic {
  id: number;
  num: number;
  kind: TopicKind;
  title: string;
  status: string;
  author: string;
  owner: string | null;
  severity: string | null;
  attempts: number;
  reopened_from: number | null;
  created: string;
  closed: string | null;
}

export interface MMessage {
  topic_id: number;
  author: string;
  author_role: string | null;
  kind: string;
  created: string;
  text: string;
}

export interface MRun {
  run_id: number;
  topic_id: number | null;
  via: "chat" | "task";
  /** agent:<id> — чей ход или запуск; не известно — null. */
  agent_key: string | null;
  cost: number;
  started: string;
}

export interface MMember {
  key: string;
  kind: MemberKind;
  roles: MemberRole[];
}

export interface MetricsData {
  topics: MTopic[];
  log: Map<number, LogEntry[]>;
  duplicates: Set<number>;
  messages: MMessage[];
  proposals: { topic_id: number; author: string; created: string }[];
  votes: { topic_id: number; voter: string; voter_kind: MemberKind; created: string }[];
  runs: MRun[];
  humanDone: { who: string; at: string }[];
  members: Map<string, MMember>;
  /** Подпись участника по ключу: owner — имя владельца, agent:<id> — имя агента, человек — его имя. */
  names: Map<string, string>;
  /** Рабочие часы комнаты (те же, что у напоминаний): по ним меряются все длительности метрик. */
  hours: ReminderSettings;
}

/** Рабочие секунды комнаты между a и b — длительность в метриках. */
export const workSeconds = (data: Pick<MetricsData, "hours">, a: string, b: string): number => workSecondsBetween(data.hours, a, b);

/** Ключ человека в комнате по users.id: владелец — owner, остальные — имя (так пишут room_members.name). */
function userKey(id: number, name: string): string {
  return id === OWNER_USER_ID ? "owner" : name;
}

/** Все данные комнаты для метрик: 12 запросов при любом числе тем. since — начало прошлого периода. */
export function loadMetricsData(db: DatabaseSync, roomId: number, projectId: number, since: string): MetricsData {
  const topics = (db.prepare("SELECT * FROM topics WHERE room_id = ? ORDER BY id").all(roomId) as Row[]).map(
    (r): MTopic => ({
      id: Number(r.id),
      num: Number(r.num),
      kind: str(r.kind) as TopicKind,
      title: str(r.title),
      status: str(r.status),
      author: str(r.author),
      owner: strOrNull(r.owner),
      severity: strOrNull(r.severity),
      attempts: Number(r.attempts),
      reopened_from: r.reopened_from === null ? null : Number(r.reopened_from),
      created: str(r.created),
      closed: strOrNull(r.closed),
    }),
  );

  const log = new Map<number, LogEntry[]>();
  const logRows = db
    .prepare(
      `SELECT l.topic_id, l.from_status, l.to_status, l.at, l.who FROM topic_status_log l
       JOIN topics t ON t.id = l.topic_id WHERE t.room_id = ? ORDER BY l.topic_id, l.id`,
    )
    .all(roomId) as Row[];
  for (const r of logRows) {
    const id = Number(r.topic_id);
    const list = log.get(id) ?? [];
    list.push({ from: str(r.from_status), to: str(r.to_status), at: str(r.at), who: str(r.who) });
    log.set(id, list);
  }

  const duplicates = new Set(
    (
      db
        .prepare("SELECT DISTINCT l.from_topic FROM topic_links l JOIN topics t ON t.id = l.from_topic WHERE t.room_id = ? AND l.kind = 'duplicate'")
        .all(roomId) as Row[]
    ).map((r) => Number(r.from_topic)),
  );

  const messages = (
    db
      .prepare(
        `SELECT topic_id, author, author_role, kind, created, text FROM room_messages
         WHERE room_id = ? AND topic_id IS NOT NULL AND kind != 'system' AND created >= ? ORDER BY id`,
      )
      .all(roomId, since) as Row[]
  ).map((r): MMessage => ({
    topic_id: Number(r.topic_id),
    author: str(r.author),
    author_role: strOrNull(r.author_role),
    kind: str(r.kind),
    created: str(r.created),
    text: str(r.text),
  }));

  const proposals = (
    db
      .prepare("SELECT p.topic_id, p.author, p.created FROM proposals p JOIN topics t ON t.id = p.topic_id WHERE t.room_id = ? AND p.created >= ?")
      .all(roomId, since) as Row[]
  ).map((r) => ({ topic_id: Number(r.topic_id), author: str(r.author), created: str(r.created) }));

  // у голоса нет своего времени — берётся время предложения
  const votes = (
    db
      .prepare(
        `SELECT p.topic_id, v.voter, v.voter_kind, p.created FROM proposal_votes v
         JOIN proposals p ON p.id = v.proposal_id JOIN topics t ON t.id = p.topic_id WHERE t.room_id = ? AND p.created >= ?`,
      )
      .all(roomId, since) as Row[]
  ).map((r) => ({ topic_id: Number(r.topic_id), voter: str(r.voter), voter_kind: str(r.voter_kind) as MemberKind, created: str(r.created) }));

  // Расход: ходы агентов в чате (room_messages.run_id) и запуски задач тем (tasks.topic_id → runs), всё по usage.cost_usd —
  // та же цифра, что topicSpent и страница расхода. Запуск, попавший в чат, не считается второй раз как запуск задачи.
  const runs = (
    db
      .prepare(
        `WITH chat AS (
           SELECT run_id, MAX(topic_id) AS topic_id, MAX(CASE WHEN author LIKE 'agent:%' THEN author END) AS agent
           FROM room_messages WHERE room_id = ? AND run_id IS NOT NULL GROUP BY run_id
         )
         SELECT r.id AS run_id, c.topic_id AS topic_id, 'chat' AS via,
           COALESCE(c.agent, CASE WHEN r.agent_id IS NOT NULL THEN 'agent:' || r.agent_id END) AS agent_key,
           u.cost_usd AS cost, r.started AS started
         FROM chat c JOIN runs r ON r.id = c.run_id JOIN usage u ON u.run_id = r.id
         UNION ALL
         SELECT r.id, t.topic_id, 'task', CASE WHEN r.agent_id IS NOT NULL THEN 'agent:' || r.agent_id END, u.cost_usd, r.started
         FROM tasks t JOIN topics p ON p.id = t.topic_id
           JOIN runs r ON r.project_id = t.project_id AND r.task_id = t.id JOIN usage u ON u.run_id = r.id
         WHERE p.room_id = ? AND t.project_id = ? AND r.id NOT IN (SELECT run_id FROM chat)`,
      )
      .all(roomId, roomId, projectId) as Row[]
  ).map(
    (r): MRun => ({
      run_id: Number(r.run_id),
      topic_id: r.topic_id === null ? null : Number(r.topic_id),
      via: r.via === "chat" ? "chat" : "task",
      agent_key: strOrNull(r.agent_key),
      cost: Number(r.cost),
      started: str(r.started),
    }),
  );

  const users = new Map(
    (db.prepare("SELECT id, name FROM users").all() as Row[]).map((r) => [Number(r.id), str(r.name)] as const),
  );
  // закрытые людьми задачи: время закрытия — updated (done-human пишет его вместе с closed_by)
  const humanDone = (
    db
      .prepare("SELECT closed_by, updated FROM tasks WHERE project_id = ? AND kind = 'human' AND status = 'done' AND closed_by IS NOT NULL AND updated >= ?")
      .all(projectId, since) as Row[]
  ).map((r) => {
    const id = Number(r.closed_by);
    return { who: userKey(id, users.get(id) ?? `user:${id}`), at: str(r.updated) };
  });

  const members = new Map<string, MMember>();
  const memberRows = db.prepare("SELECT kind, agent_id, name, role FROM room_members WHERE room_id = ? ORDER BY id").all(roomId) as Row[];
  for (const r of memberRows) {
    const key = r.kind === "agent" ? `agent:${Number(r.agent_id)}` : str(r.name);
    const m = members.get(key) ?? { key, kind: str(r.kind) as MemberKind, roles: [] };
    const role = str(r.role) as MemberRole;
    if (!m.roles.includes(role)) m.roles.push(role);
    members.set(key, m);
  }
  const owner = members.get("owner") ?? { key: "owner", kind: "human" as const, roles: [] };
  if (!owner.roles.includes("owner")) owner.roles.unshift("owner");
  members.set("owner", owner);

  const names = new Map<string, string>();
  for (const r of db.prepare("SELECT id, name FROM agents").all() as Row[]) names.set(`agent:${Number(r.id)}`, str(r.name));
  names.set("owner", users.get(OWNER_USER_ID) ?? "владелец");

  return { topics, log, duplicates, messages, proposals, votes, runs, humanDone, members, names, hours: getReminderSettings(db, roomId) };
}
