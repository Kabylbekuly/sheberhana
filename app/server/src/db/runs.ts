import type { DatabaseSync } from "node:sqlite";
import { RunSchema, UsageSchema, UsageSummarySchema } from "@sheberhana/shared";
import type { Run, Usage, UsageCut, UsagePeriod, UsageSummary } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { addDays, parseSecond, weekBounds } from "../quota/compute.ts";
import type { Bounds } from "../quota/compute.ts";
import { WEEK_HOURS, snapshotBounds } from "../quota/percent.ts";
import { listEvents } from "./tasks.ts";
import { engineLimit, latestWindowSnapshot, runWeekPercents } from "./quota.ts";

type Row = Record<string, unknown>;
type SqlValue = string | number | null;
/** Сумма строки разреза: процент недельного лимита — null, если ни у одного запуска его нет. */
type Agg = {
  key: string;
  runs: number;
  tokens: number;
  output: number;
  cost_usd: number;
  seconds: number;
  week_pct: number | null;
  estimate: boolean;
};

function toRun(row: Row): Run {
  const obj: Record<string, unknown> = {
    id: row.id,
    project_id: row.project_id,
    task_id: row.task_id,
    agent: row.agent,
    role: row.role,
    engine: row.engine,
    started: row.started,
    status: row.status,
    exit_code: row.exit_code,
    seconds: row.seconds,
  };
  if (row.model !== null) obj.model = row.model;
  if (row.finished !== null) obj.finished = row.finished;
  if (row.agent_id !== null && row.agent_id !== undefined) obj.agent_id = row.agent_id;
  for (const key of ["complexity", "model_source", "model_reason"]) {
    if (row[key] !== null && row[key] !== undefined) obj[key] = row[key];
  }
  if (typeof row.account_id === "string" && row.account_id !== "default") obj.account_id = row.account_id;
  if (row.engine_session_id !== null && row.engine_session_id !== undefined) obj.engine_session_id = row.engine_session_id;
  return RunSchema.parse(obj);
}

/** Идентификатор сессии CLI движка запуска. */
export function setRunSession(db: DatabaseSync, id: number, sessionId: string): void {
  db.prepare("UPDATE runs SET engine_session_id = ? WHERE id = ?").run(sessionId, id);
}

/** Последний запуск задачи в роли исполнителя (по id), если он есть. */
export function lastWorkerRun(db: DatabaseSync, projectId: number, taskId: string): Run | undefined {
  const row = db
    .prepare("SELECT * FROM runs WHERE project_id = ? AND task_id = ? AND role = 'worker' ORDER BY id DESC LIMIT 1")
    .get(projectId, taskId);
  return row ? toRun(row) : undefined;
}

/**
 * Можно ли продолжить сессию CLI: последний запуск исполнителя шёл на том же движке и записал идентификатор сессии,
 * после него задача встала на паузу, владелец ответил, и с тех пор в журнале только снятие паузы и взятие в работу.
 * Иначе (возврат, перенос на другой движок, обычный повтор) — полный запуск с нуля.
 */
export function resumeAfterAnswer(
  db: DatabaseSync,
  projectId: number,
  taskId: string,
  engine: string,
  account: string = "default",
): { sessionId: string; answer: string } | null {
  const run = lastWorkerRun(db, projectId, taskId);
  if (!run || run.engine !== engine || (run.account_id ?? "default") !== account || !run.engine_session_id || !run.finished) return null;
  const events = listEvents(db, projectId, taskId);
  const at = events.findLastIndex((e) => e.who === "owner" && e.text.startsWith("владелец: "));
  if (at < 0) return null;
  const answer = events[at]!;
  // время событий журнала — с точностью до минуты, у запуска — до секунды: сравниваем по минутам
  if (answer.time < run.finished.slice(0, 16)) return null;
  if (!events.slice(0, at).some((e) => e.kind === "hold" && e.time >= run.started.slice(0, 16))) return null;
  if (!events.slice(at + 1).every((e) => e.kind === "resume" || e.kind === "take" || e.kind === "usage")) return null;
  return { sessionId: run.engine_session_id, answer: answer.text.slice("владелец: ".length) };
}

export function getRun(db: DatabaseSync, id: number): Run | undefined {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
  return row ? toRun(row) : undefined;
}

export function insertRun(db: DatabaseSync, run: Omit<Run, "id" | "finished" | "status" | "exit_code" | "seconds">): Run {
  const res = db
    .prepare(
      `INSERT INTO runs (project_id, task_id, agent, agent_id, role, engine, model, started, status,
         complexity, model_source, model_reason, account_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
    )
    .run(
      run.project_id,
      run.task_id,
      run.agent,
      run.agent_id ?? null,
      run.role,
      run.engine,
      run.model ?? null,
      run.started,
      run.complexity ?? null,
      run.model_source ?? null,
      run.model_reason ?? null,
      run.account_id ?? "default",
    );
  return getRun(db, Number(res.lastInsertRowid))!;
}

export function finishRun(
  db: DatabaseSync,
  id: number,
  r: { finished: string; status: string; exit_code: number | null; seconds: number },
): Run {
  db.prepare("UPDATE runs SET finished = ?, status = ?, exit_code = ?, seconds = ? WHERE id = ?").run(
    r.finished,
    r.status,
    r.exit_code,
    r.seconds,
    id,
  );
  const run = getRun(db, id);
  if (!run) throw new Error(`Запуск ${id} не найден`);
  return run;
}

/** pid процесса движка запуска (группа процессов). */
export function setRunPid(db: DatabaseSync, id: number, pid: number): void {
  db.prepare("UPDATE runs SET pid = ? WHERE id = ?").run(pid, id);
}

/** Незавершённые запуски (status = running) с pid процесса, если он записан; нужны после падения сервиса. */
export function unfinishedRunPids(db: DatabaseSync): { id: number; engine: string; started: string; pid: number | null }[] {
  return db
    .prepare("SELECT id, engine, started, pid FROM runs WHERE status = 'running' ORDER BY id")
    .all()
    .map((r) => ({
      id: Number(r.id),
      engine: String(r.engine),
      started: String(r.started),
      pid: r.pid === null || r.pid === undefined ? null : Number(r.pid),
    }));
}

export function listRuns(db: DatabaseSync, filter: { projectId: number; taskId?: string }): Run[] {
  if (filter.taskId !== undefined) {
    return db
      .prepare("SELECT * FROM runs WHERE project_id = ? AND task_id = ? ORDER BY id")
      .all(filter.projectId, filter.taskId)
      .map(toRun);
  }
  return db.prepare("SELECT * FROM runs WHERE project_id = ? ORDER BY id").all(filter.projectId).map(toRun);
}

export function runningRuns(db: DatabaseSync, projectId?: number): Run[] {
  if (projectId !== undefined) {
    return db.prepare("SELECT * FROM runs WHERE status = 'running' AND project_id = ? ORDER BY id").all(projectId).map(toRun);
  }
  return db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY id").all().map(toRun);
}

export function insertUsage(db: DatabaseSync, usage: Usage): void {
  db.prepare(
    `INSERT INTO usage (run_id, status, turns, input, output, cache_read, cache_write, cost_usd, model, cost_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    usage.run_id,
    usage.status,
    usage.turns,
    usage.input,
    usage.output,
    usage.cache_read,
    usage.cache_write,
    usage.cost_usd,
    usage.model,
    usage.cost_source ?? (usage.cost_usd > 0 ? "engine" : "none"),
  );
}

export function getUsage(db: DatabaseSync, runId: number): Usage | undefined {
  const row = db.prepare("SELECT * FROM usage WHERE run_id = ?").get(runId);
  if (!row) return undefined;
  // cost_source отдаём, только когда цену дал не движок: у прежних записей форма ответа не меняется
  const { cost_source, ...rest } = row;
  return UsageSchema.parse(cost_source === "engine" ? { ...rest } : { ...rest, cost_source });
}

const TOKENS = "(u.input + u.output + u.cache_read + u.cache_write)";

export function usageSince(
  db: DatabaseSync,
  since: string,
  projectId?: number,
  agentId?: number,
): { cost_usd: number; tokens: number } {
  let sql = `SELECT COALESCE(SUM(u.cost_usd), 0) AS cost_usd, COALESCE(SUM(${TOKENS}), 0) AS tokens
    FROM runs r JOIN usage u ON u.run_id = r.id WHERE r.started >= ?`;
  const params: SqlValue[] = [since];
  if (projectId !== undefined) {
    sql += " AND r.project_id = ?";
    params.push(projectId);
  }
  if (agentId !== undefined) {
    sql += " AND r.agent_id = ?";
    params.push(agentId);
  }
  const row = db.prepare(sql).get(...params) as { cost_usd: number; tokens: number };
  return { cost_usd: Number(row.cost_usd), tokens: Number(row.tokens) };
}

const KEY_EXPR: Record<UsageCut, string> = {
  task: "COALESCE(r.task_id, '')",
  agent: "r.agent",
  engine: "r.engine",
  model: "u.model",
  day: "substr(r.started, 1, 10)",
  project: "CAST(r.project_id AS TEXT)",
  feature: "COALESCE(roots.root_id, r.task_id, '')",
  run: "CAST(r.id AS TEXT)",
};

/** Корень каждой задачи: сама задача без родителя или вершина цепочки parent_id (рекурсивно, по проекту). */
const TASK_ROOTS = `WITH RECURSIVE roots(project_id, id, root_id) AS (
  SELECT project_id, id, id FROM tasks WHERE parent_id IS NULL
  UNION ALL
  SELECT t.project_id, t.id, roots.root_id FROM tasks t
    JOIN roots ON t.project_id = roots.project_id AND t.parent_id = roots.id
)`;

/** Границы периода расхода движка: текущая неделя лимита (по снимку или по настройке), прошлая или null — всё время. */
function periodBounds(db: DatabaseSync, engine: string, period: UsagePeriod, now: Date): Bounds | null {
  if (period === "all") return null;
  const snap = latestWindowSnapshot(db, engine, "seven_day", nowSecond(now));
  const cur = snap ? snapshotBounds(snap.resets_at, WEEK_HOURS) : weekBounds(now, engineLimit(db, engine).week_start);
  if (period === "week") return cur;
  return { since: nowSecond(addDays(parseSecond(cur.since), -7)), resets_at: cur.since };
}

/**
 * Расход по разрезу `by` за период `period` (в API по умолчанию — текущая неделя лимита).
 * Проценты недельного лимита считаются по всем запускам движка, а не по выбранным: фильтры проекта и агента
 * только отбирают строки.
 */
export function usageSummary(
  db: DatabaseSync,
  by: UsageCut,
  projectId?: number,
  agentId?: number,
  period: UsagePeriod = "all",
  now: Date = new Date(),
): UsageSummary {
  const rows = db
    .prepare(
      `${TASK_ROOTS}
       SELECT r.id AS id, r.engine AS engine, r.started AS started, r.project_id AS project_id,
         r.agent_id AS agent_id, u.status AS status, u.output AS output, ${TOKENS} AS tokens,
         u.cost_usd AS cost_usd, r.seconds AS seconds, ${KEY_EXPR[by]} AS key
       FROM runs r JOIN usage u ON u.run_id = r.id
         LEFT JOIN roots ON roots.project_id = r.project_id AND roots.id = r.task_id`,
    )
    .all();
  const pct = runWeekPercents(db);
  const bounds = new Map<string, Bounds | null>();
  const aggs = new Map<string, Agg>();
  let failed = 0;
  for (const r of rows) {
    if (projectId !== undefined && Number(r.project_id) !== projectId) continue;
    if (agentId !== undefined && Number(r.agent_id) !== agentId) continue;
    const engine = String(r.engine);
    if (!bounds.has(engine)) bounds.set(engine, periodBounds(db, engine, period, now));
    const b = bounds.get(engine);
    const started = String(r.started);
    if (b && (started < b.since || started >= b.resets_at)) continue;
    const key = String(r.key);
    const a: Agg = aggs.get(key) ?? {
      key, runs: 0, tokens: 0, output: 0, cost_usd: 0, seconds: 0, week_pct: null, estimate: false,
    };
    a.runs += 1;
    a.tokens += Number(r.tokens);
    a.output += Number(r.output);
    a.cost_usd += Number(r.cost_usd);
    a.seconds += Number(r.seconds);
    const p = pct.get(Number(r.id));
    if (p) {
      a.estimate = a.estimate || p.estimate;
      if (p.pct !== null) a.week_pct = (a.week_pct ?? 0) + p.pct;
    }
    if (String(r.status) !== "ok") failed += 1;
    aggs.set(key, a);
  }
  const list = [...aggs.values()].sort(
    (x, y) => y.cost_usd - x.cost_usd || y.tokens - x.tokens || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0),
  );
  const total = { runs: 0, tokens: 0, output: 0, cost_usd: 0, seconds: 0, week_pct: null as number | null, estimate: false };
  for (const r of list) {
    total.runs += r.runs;
    total.tokens += r.tokens;
    total.output += r.output;
    total.cost_usd += r.cost_usd;
    total.seconds += r.seconds;
    total.estimate = total.estimate || r.estimate;
    if (r.week_pct !== null) total.week_pct = (total.week_pct ?? 0) + r.week_pct;
  }
  return UsageSummarySchema.parse({ total, failed, rows: list });
}
