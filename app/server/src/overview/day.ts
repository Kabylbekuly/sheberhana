import type { DatabaseSync } from "node:sqlite";
import { DayListSchema, DayReportSchema } from "@sheberhana/shared";
import type {
  DayBouncedTask,
  DayDoneTask,
  DayEventTask,
  DayHeldTask,
  DayHoldKind,
  DayList,
  DayPlan,
  DayReport,
  DayTask,
  DayUsage,
  DayUsageRow,
  Task,
  TaskEventKind,
} from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { isMerged, pickNext, takeBlocker } from "../core/rules.ts";
import { listTasks } from "../db/tasks.ts";

// Сводка дня и план на сегодня по проекту — только из данных доски (журнал, задачи, запуски).
// Задача закрыта за день — событие done (без проверки) или approve (одобрена проверкой).
// Загрузчики берут охват: номер проекта или null — все неотключённые проекты (для overview/day-all.ts);
// число запросов не зависит ни от числа задач, ни от числа проектов.

type Row = Record<string, unknown>;
/** Номер проекта или null — все неотключённые проекты. */
export type DayScope = number | null;

const CLOSE_KINDS = new Set<TaskEventKind>(["done", "approve"]);
const HOLD_KINDS = new Set<TaskEventKind>(["hold", "hold_owner", "hold_auto"]);
const BOUNCE_PREFIX = "СЛИЯНИЕ НЕ ПРОШЛО: ";
const BOUNCE_TAIL = ". Задача возвращена в new";
const HOLD_PREFIX = "HOLD: ";
const KIND_FN = "sheber_day_event_kind";
const TOKENS = "(COALESCE(u.input, 0) + COALESCE(u.output, 0) + COALESCE(u.cache_read, 0) + COALESCE(u.cache_write, 0))";

/** Условие охвата на столбец project_id (параметр ?1). */
function inScope(col: string): string {
  return `((?1 IS NULL AND ${col} IN (SELECT id FROM projects WHERE archived = 0)) OR ${col} = ?1)`;
}

export interface DayEvent {
  project_id: number;
  task_id: string;
  time: string;
  text: string;
  kind: TaskEventKind;
}

function kindOf(row: Row): TaskEventKind {
  const k = String(row.kind ?? "");
  return k === "" ? eventKind(String(row.text), String(row.who)) : (k as TaskEventKind);
}

function dayTask(t: Task): DayTask {
  const out: DayTask = { id: t.id, title: t.title, area: t.area };
  if (t.owner) out.owner = t.owner;
  return out;
}

export function bounceReason(text: string): string {
  let s = text.startsWith(BOUNCE_PREFIX) ? text.slice(BOUNCE_PREFIX.length) : text;
  const tail = s.indexOf(BOUNCE_TAIL);
  if (tail >= 0) s = s.slice(0, tail);
  return s;
}

function holdReason(text: string): string {
  return text.startsWith(HOLD_PREFIX) ? text.slice(HOLD_PREFIX.length) : text;
}

// Последнее событие дня по каждой задаче, в порядке времени этих событий.
function lastPerTask(events: DayEvent[], pick: (e: DayEvent) => boolean): DayEvent[] {
  const last = new Map<string, DayEvent>();
  for (const e of events) {
    if (!pick(e)) continue;
    last.delete(e.task_id);
    last.set(e.task_id, e);
  }
  return [...last.values()];
}

/** События журнала за день в охвате, по времени. */
export function loadDayEvents(db: DatabaseSync, scope: DayScope, date: string): DayEvent[] {
  return db
    .prepare(
      `SELECT project_id, task_id, time, who, text, kind FROM task_events
       WHERE ${inScope("project_id")} AND time >= ?2 AND time <= ?3 ORDER BY time, id`,
    )
    .all(scope, `${date} 00:00`, `${date} 23:59`)
    .map((r) => ({
      project_id: Number(r.project_id),
      task_id: String(r.task_id),
      time: String(r.time),
      text: String(r.text),
      kind: kindOf(r),
    }));
}

function usageRows(db: DatabaseSync, scope: DayScope, date: string, keyExpr: string): Map<number, DayUsageRow[]> {
  const rows = db
    .prepare(
      `SELECT r.project_id AS project_id, ${keyExpr} AS key, COUNT(*) AS runs, COALESCE(SUM(${TOKENS}), 0) AS tokens,
         COALESCE(SUM(u.cost_usd), 0) AS cost_usd
       FROM runs r LEFT JOIN usage u ON u.run_id = r.id
       WHERE ${inScope("r.project_id")} AND substr(r.started, 1, 10) = ?2
       GROUP BY r.project_id, key ORDER BY cost_usd DESC, tokens DESC, key`,
    )
    .all(scope, date);
  const out = new Map<number, DayUsageRow[]>();
  for (const r of rows) {
    const pid = Number(r.project_id);
    const list = out.get(pid) ?? [];
    list.push({ key: String(r.key), runs: Number(r.runs), tokens: Number(r.tokens), cost_usd: Number(r.cost_usd) });
    out.set(pid, list);
  }
  return out;
}

/** Итог расхода по строкам разбивки по исполнителям. */
export function usageOf(by_agent: DayUsageRow[], by_model: DayUsageRow[]): DayUsage {
  const total = { tokens: 0, cost_usd: 0, runs: 0 };
  for (const r of by_agent) {
    total.tokens += r.tokens;
    total.cost_usd += r.cost_usd;
    total.runs += r.runs;
  }
  return { ...total, by_agent, by_model };
}

/** Расход за день по проектам охвата; проекта без запусков в карте нет. */
export function loadDayUsage(db: DatabaseSync, scope: DayScope, date: string): Map<number, DayUsage> {
  const agents = usageRows(db, scope, date, "r.agent");
  const models = usageRows(db, scope, date, "COALESCE(NULLIF(u.model, ''), r.model, '')");
  const out = new Map<number, DayUsage>();
  for (const [pid, by_agent] of agents) out.set(pid, usageOf(by_agent, models.get(pid) ?? []));
  return out;
}

/** Вид последней паузы каждой задачи на паузе в охвате; ключ — `${project_id} ${task_id}`. */
export function loadHoldKinds(db: DatabaseSync, scope: DayScope): Map<string, DayHoldKind> {
  const rows = db
    .prepare(
      `SELECT e.project_id, e.task_id, e.who, e.text, e.kind FROM task_events e
       JOIN tasks t ON t.project_id = e.project_id AND t.id = e.task_id
       WHERE ${inScope("e.project_id")} AND t.status = 'hold' ORDER BY e.id DESC`,
    )
    .all(scope);
  const out = new Map<string, DayHoldKind>();
  for (const r of rows) {
    const key = holdKey(Number(r.project_id), String(r.task_id));
    if (out.has(key)) continue;
    const k = kindOf(r);
    if (HOLD_KINDS.has(k)) out.set(key, k as DayHoldKind);
  }
  return out;
}

export function holdKey(projectId: number, taskId: string): string {
  return `${projectId} ${taskId}`;
}

function buildPlan(tasks: Task[], holdKind: (taskId: string) => DayHoldKind | null): DayPlan {
  const key = (t: Task) => `${t.priority} ${t.id}`;
  const byKey = (a: Task, b: Task) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  const fresh = tasks.filter((t) => t.status === "new").sort(byKey);
  const ready: Task[] = [];
  const blocked: DayPlan["blocked"] = [];
  for (const t of fresh) {
    const why = takeBlocker(t, tasks);
    if (why === null) ready.push(t);
    else blocked.push({ ...dayTask(t), reason: why });
  }
  // первой исполнитель возьмёт ту, что выберет pickNext
  const first = pickNext(tasks);
  if (first) {
    const i = ready.findIndex((t) => t.id === first.id);
    if (i > 0) ready.unshift(...ready.splice(i, 1));
  }
  return {
    in_work: tasks.filter((t) => t.status === "work").map(dayTask),
    in_review: tasks.filter((t) => t.status === "review").map(dayTask),
    ready: ready.map(dayTask),
    blocked,
    waiting_owner: tasks
      .filter((t) => t.status === "hold")
      .map((t) => ({ ...dayTask(t), reason: t.hold_reason ?? "", kind: holdKind(t.id) })),
  };
}

export function dayPlan(db: DatabaseSync, projectId: number, tasks: Task[]): DayPlan {
  const kinds = loadHoldKinds(db, projectId);
  return buildPlan(tasks, (id) => kinds.get(holdKey(projectId, id)) ?? null);
}

export interface DayInput {
  date: string;
  /** «YYYY-MM-DD HH:MM»; план только если date — сегодня. */
  now: string;
  /** Задачи проекта в порядке приоритета и номера. */
  tasks: Task[];
  /** События дня этого проекта по времени. */
  events: DayEvent[];
  usage: DayUsage;
  holdKind: (taskId: string) => DayHoldKind | null;
}

/** Сводка дня проекта из уже загруженных данных — без запросов к базе. */
export function buildDayReport(input: DayInput): DayReport {
  const { date, now, tasks } = input;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const events = input.events.filter((e) => byId.has(e.task_id));
  const base = (e: DayEvent): DayEventTask => ({ ...dayTask(byId.get(e.task_id)!), time: e.time });

  const done: DayDoneTask[] = lastPerTask(events, (e) => CLOSE_KINDS.has(e.kind)).map((e) => ({
    ...base(e),
    merged: isMerged(byId.get(e.task_id)!),
  }));
  const merged = lastPerTask(events, (e) => e.kind === "merged").map(base);
  const bounced: DayBouncedTask[] = lastPerTask(events, (e) => e.kind === "bounced").map((e) => ({
    ...base(e),
    reason: bounceReason(e.text),
  }));
  const held: DayHeldTask[] = lastPerTask(events, (e) => HOLD_KINDS.has(e.kind)).map((e) => ({
    ...base(e),
    reason: holdReason(e.text),
    kind: e.kind as DayHoldKind,
  }));
  const created = lastPerTask(events, (e) => e.kind === "created").map(base);

  const plan = date === now.slice(0, 10) ? buildPlan(tasks, input.holdKind) : null;
  return DayReportSchema.parse({ date, done, merged, bounced, held, created, usage: input.usage, plan });
}

/** Сводка дня `date` (YYYY-MM-DD); `now` — «YYYY-MM-DD HH:MM», план только если date — сегодня. */
export function dayReport(db: DatabaseSync, projectId: number, date: string, now: string): DayReport {
  const today = date === now.slice(0, 10);
  const kinds = today ? loadHoldKinds(db, projectId) : new Map<string, DayHoldKind>();
  return buildDayReport({
    date,
    now,
    tasks: listTasks(db, projectId),
    events: loadDayEvents(db, projectId, date),
    usage: loadDayUsage(db, projectId, date).get(projectId) ?? usageOf([], []),
    holdKind: (id) => kinds.get(holdKey(projectId, id)) ?? null,
  });
}

export interface DayCountRow {
  date: string;
  done: number;
  merged: number;
  cost_usd: number;
  /** Сколько проектов с событиями или запусками в этот день. */
  projects: number;
}

/** Дни с событиями журнала или запусками в охвате, от новых к старым. */
export function loadDayCounts(db: DatabaseSync, scope: DayScope, limit: number): DayCountRow[] {
  db.function(KIND_FN, { deterministic: true }, (text, who) => eventKind(String(text), String(who)));
  const kind = `CASE WHEN e.kind = '' OR e.kind IS NULL THEN ${KIND_FN}(e.text, e.who) ELSE e.kind END`;
  const rows = db
    .prepare(
      `WITH ev AS (
         SELECT substr(e.time, 1, 10) AS day, e.project_id AS project_id, e.task_id AS task_id, ${kind} AS kind
         FROM task_events e WHERE ${inScope("e.project_id")}
       ),
       active AS (
         SELECT day, project_id FROM ev
         UNION
         SELECT substr(r.started, 1, 10) AS day, r.project_id AS project_id FROM runs r WHERE ${inScope("r.project_id")}
       ),
       days AS (
         SELECT day, COUNT(*) AS n FROM active GROUP BY day
       ),
       closed AS (
         SELECT day, COUNT(DISTINCT project_id || ' ' || task_id) AS n FROM ev WHERE kind IN ('done', 'approve') GROUP BY day
       ),
       merged AS (
         SELECT day, COUNT(DISTINCT project_id || ' ' || task_id) AS n FROM ev WHERE kind = 'merged' GROUP BY day
       ),
       cost AS (
         SELECT substr(r.started, 1, 10) AS day, SUM(u.cost_usd) AS usd
         FROM runs r JOIN usage u ON u.run_id = r.id WHERE ${inScope("r.project_id")} GROUP BY day
       )
       SELECT d.day AS date, d.n AS projects, COALESCE(c.n, 0) AS done, COALESCE(m.n, 0) AS merged,
         COALESCE(x.usd, 0) AS cost_usd
       FROM days d
       LEFT JOIN closed c ON c.day = d.day
       LEFT JOIN merged m ON m.day = d.day
       LEFT JOIN cost x ON x.day = d.day
       ORDER BY d.day DESC LIMIT ?2`,
    )
    .all(scope, limit);
  return rows.map((r) => ({
    date: String(r.date),
    done: Number(r.done),
    merged: Number(r.merged),
    cost_usd: Number(r.cost_usd),
    projects: Number(r.projects),
  }));
}

/** Дни с событиями журнала или запусками, от новых к старым. */
export function listDays(db: DatabaseSync, projectId: number, limit: number): DayList {
  return DayListSchema.parse(
    loadDayCounts(db, projectId, limit).map((r) => ({ date: r.date, done: r.done, merged: r.merged, cost_usd: r.cost_usd })),
  );
}
