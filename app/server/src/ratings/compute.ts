import type { DatabaseSync } from "node:sqlite";
import { AgentRatingSchema, COMPLEXITY_ORDER, RatingRowSchema } from "@sheberhana/shared";
import type { Agent, AgentRating, Complexity, RatingRow, RatingStats, RatingTask, Role, TaskRating } from "@sheberhana/shared";
import { nowMinute } from "../core/time.ts";
import { getAgent, listAgents, listModels } from "../db/agents.ts";
import { closerRun, listAllRatings } from "../db/ratings.ts";
import type { RatedSubject } from "../db/ratings.ts";
import { listRoles } from "../db/roles.ts";

// Цифры оценки по субъектам. Субъект — агент, если запуск исполнителя, закрывший задачу, был от агента;
// иначе модель (движок + модель), подпись «Sonnet (без агента)».
// Задача засчитывается тому, чей запуск её закрыл: последний удачный запуск исполнителя перед слиянием.

export interface RatingFilter {
  /** Период в днях по времени слияния; 0 — всё время. По умолчанию 30. */
  days?: number;
  /** Ключ роли агента (roles.key); анонимные строки при фильтре по роли не попадают. */
  role?: string;
  complexity?: Complexity;
  now?: Date;
}

/** Слитая задача со всем, что нужно для цифр. */
export interface TaskFact {
  project_id: number;
  task_id: string;
  title: string;
  complexity: Complexity;
  /** Время слияния (YYYY-MM-DD HH:MM). */
  merged: string;
  subject: RatedSubject;
  key: string;
  first_time: boolean;
  returns: number;
  holds: number;
  check_failed: number;
  seconds: number;
  cost: number;
}

export const DEFAULT_DAYS = 30;
const RECENT = 20;

export function subjectKey(s: RatedSubject): string {
  return s.agent_id !== null ? `agent:${s.agent_id}` : `model:${s.engine}:${s.model}`;
}

const tk = (projectId: number, taskId: string) => `${projectId} ${taskId}`;

/** Начало периода (YYYY-MM-DD HH:MM) или null — всё время. */
export function periodStart(days: number, now = new Date()): string | null {
  if (days <= 0) return null;
  return nowMinute(new Date(now.getTime() - days * 86_400_000));
}

/** Раздел «Итог» без комментариев, обрезанный. */
export function summaryOf(body: string, max = 300): string {
  const out: string[] = [];
  let inSec = false;
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) {
      inSec = line.startsWith("## Итог");
      continue;
    }
    if (inSec) out.push(line);
  }
  const text = out.join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Слитые задачи периода с субъектом и счётчиками. Задачи без запусков исполнителя не входят: оценивать некого.
 * Тела задач не читаются (журнал помех № 15: тела всех слитых задач тянули рейтинг главной на десятки мс):
 * итог нужен только карточке агента — она читает тела своих последних задач сама.
 */
export function taskFacts(db: DatabaseSync, filter: RatingFilter = {}): TaskFact[] {
  const since = periodStart(filter.days ?? DEFAULT_DAYS, filter.now);
  const tasks = db
    .prepare(
      `SELECT * FROM (
         SELECT t.project_id, t.id, t.title, t.complexity,
           COALESCE((SELECT MAX(e.time) FROM task_events e
                     WHERE e.project_id = t.project_id AND e.task_id = t.id AND e.kind = 'merged'), substr(t.updated, 1, 16)) AS merged_at
         FROM tasks t WHERE t.merged IS NOT NULL AND t.merged != ''
       ) WHERE ? IS NULL OR merged_at >= ?
       ORDER BY merged_at, project_id, id`,
    )
    .all(since, since);

  const counts = new Map<string, Record<string, number>>();
  for (const r of db
    .prepare(
      `SELECT project_id, task_id, kind, COUNT(*) AS n FROM task_events
       WHERE kind IN ('reject', 'bounced', 'check_failed', 'hold') GROUP BY project_id, task_id, kind`,
    )
    .all()) {
    const k = tk(Number(r.project_id), String(r.task_id));
    const c = counts.get(k) ?? {};
    c[String(r.kind)] = Number(r.n);
    counts.set(k, c);
  }

  const spend = new Map<string, { seconds: number; cost: number }>();
  for (const r of db
    .prepare(
      `SELECT r.project_id, r.task_id,
         SUM(CASE WHEN r.role = 'worker' THEN r.seconds ELSE 0 END) AS seconds,
         SUM(COALESCE(u.cost_usd, 0)) AS cost
       FROM runs r LEFT JOIN usage u ON u.run_id = r.id
       WHERE r.task_id IS NOT NULL GROUP BY r.project_id, r.task_id`,
    )
    .all()) {
    spend.set(tk(Number(r.project_id), String(r.task_id)), { seconds: Number(r.seconds ?? 0), cost: Number(r.cost ?? 0) });
  }

  const out: TaskFact[] = [];
  for (const t of tasks) {
    const pid = Number(t.project_id);
    const id = String(t.id);
    const merged = String(t.merged_at);
    const complexity = (t.complexity ?? "normal") as Complexity;
    if (filter.complexity && complexity !== filter.complexity) continue;
    const run = closerRun(db, pid, id, merged);
    if (!run) continue;
    const subject: RatedSubject = { agent_id: run.agent_id, engine: run.engine, model: run.model };
    const c = counts.get(tk(pid, id)) ?? {};
    const reject = c.reject ?? 0;
    const bounced = c.bounced ?? 0;
    const checkFailed = c.check_failed ?? 0;
    const sp = spend.get(tk(pid, id)) ?? { seconds: 0, cost: 0 };
    out.push({
      project_id: pid,
      task_id: id,
      title: String(t.title),
      complexity,
      merged,
      subject,
      key: subjectKey(subject),
      first_time: reject + bounced + checkFailed === 0,
      returns: reject + bounced,
      holds: c.hold ?? 0,
      check_failed: checkFailed,
      seconds: sp.seconds,
      cost: sp.cost,
    });
  }
  return out;
}

// ---------- накопление ----------

interface Acc {
  tasks: number;
  first_time: number;
  returns: number;
  holds: number;
  check_failed: number;
  seconds: number;
  cost: number;
  owner: number[];
  reviewer: number[];
}

const emptyAcc = (): Acc => ({ tasks: 0, first_time: 0, returns: 0, holds: 0, check_failed: 0, seconds: 0, cost: 0, owner: [], reviewer: [] });

function addTask(a: Acc, f: TaskFact): void {
  a.tasks++;
  if (f.first_time) a.first_time++;
  a.returns += f.returns;
  a.holds += f.holds;
  a.check_failed += f.check_failed;
  a.seconds += f.seconds;
  a.cost += f.cost;
}

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;
const avg = (xs: number[]) => (xs.length === 0 ? null : round(xs.reduce((s, x) => s + x, 0) / xs.length, 2));

function stats(a: Acc): RatingStats {
  const n = a.tasks;
  return {
    tasks: n,
    first_time: a.first_time,
    avg_returns: n ? round(a.returns / n, 2) : 0,
    holds: a.holds,
    check_failed: a.check_failed,
    avg_seconds: n ? Math.round(a.seconds / n) : 0,
    avg_cost_usd: n ? round(a.cost / n, 4) : 0,
    owner_stars: avg(a.owner),
    owner_count: a.owner.length,
    reviewer_stars: avg(a.reviewer),
    reviewer_count: a.reviewer.length,
  };
}

// ---------- подписи ----------

interface Names {
  agents: Map<number, Agent>;
  roles: Map<number, Role>;
  models: Map<string, string>;
}

function names(db: DatabaseSync): Names {
  const models = new Map<string, string>();
  for (const m of listModels(db)) if (!models.has(m.model_id)) models.set(m.model_id, m.name || m.model_id);
  return {
    agents: new Map(listAgents(db).map((a) => [a.id, a])),
    roles: new Map(listRoles(db).map((r) => [r.id, r])),
    models,
  };
}

type Meta = Omit<RatingRow, keyof RatingStats | "by_complexity">;

function meta(n: Names, s: RatedSubject): Meta {
  const agent = s.agent_id !== null ? n.agents.get(s.agent_id) : undefined;
  if (agent) {
    const model = agent.model ?? s.model;
    const engine = agent.model ? agent.engine : s.engine || agent.engine;
    const modelName = model ? (n.models.get(model) ?? model) : engine;
    const role = agent.role_id !== undefined ? n.roles.get(agent.role_id) : undefined;
    return {
      key: `agent:${agent.id}`,
      kind: "agent",
      agent_id: agent.id,
      label: role ? `${role.title} · ${modelName}` : agent.name,
      role: role?.key ?? null,
      role_title: role?.title ?? null,
      engine,
      model,
      model_name: modelName,
    };
  }
  const modelName = s.model ? (n.models.get(s.model) ?? s.model) : s.engine || "?";
  return {
    key: subjectKey({ agent_id: null, engine: s.engine, model: s.model }),
    kind: "model",
    agent_id: null,
    label: `${modelName} (без агента)`,
    role: null,
    role_title: null,
    engine: s.engine,
    model: s.model,
    model_name: modelName,
  };
}

// ---------- строки ----------

interface Group {
  meta: Meta;
  all: Acc;
  by: Partial<Record<Complexity, Acc>>;
}

function build(db: DatabaseSync, filter: RatingFilter): { groups: Map<string, Group>; facts: TaskFact[]; ratings: TaskRating[] } {
  const n = names(db);
  const facts = taskFacts(db, filter);
  const groups = new Map<string, Group>();
  const group = (s: RatedSubject): Group => {
    const m = meta(n, s);
    let g = groups.get(m.key);
    if (!g) {
      g = { meta: m, all: emptyAcc(), by: {} };
      groups.set(m.key, g);
    }
    return g;
  };
  const byTask = new Map<string, TaskFact>();
  for (const f of facts) {
    byTask.set(tk(f.project_id, f.task_id), f);
    const g = group(f.subject);
    addTask(g.all, f);
    addTask((g.by[f.complexity] ??= emptyAcc()), f);
  }
  // звёзды — тому, кого оценили (записано в оценке), по задачам периода
  const ratings = listAllRatings(db).filter((r) => byTask.has(tk(r.project_id, r.task_id)));
  for (const r of ratings) {
    if (r.agent_id === null && r.engine === "") continue;
    const f = byTask.get(tk(r.project_id, r.task_id))!;
    const g = group({ agent_id: r.agent_id, engine: r.engine, model: r.model });
    const list = r.by_kind === "owner" ? "owner" : "reviewer";
    g.all[list].push(r.stars);
    (g.by[f.complexity] ??= emptyAcc())[list].push(r.stars);
  }
  return { groups, facts, ratings };
}

function toRow(g: Group): RatingRow {
  const by: RatingRow["by_complexity"] = {};
  for (const c of COMPLEXITY_ORDER) {
    const a = g.by[c];
    if (a) by[c] = stats(a);
  }
  return RatingRowSchema.parse({ ...g.meta, ...stats(g.all), by_complexity: by });
}

/** Строки по субъектам: больше слитых задач — выше. */
export function ratingRows(db: DatabaseSync, filter: RatingFilter = {}): RatingRow[] {
  const { groups } = build(db, filter);
  return [...groups.values()]
    .map(toRow)
    .filter((r) => !filter.role || r.role === filter.role)
    .sort((a, b) => b.tasks - a.tasks || a.label.localeCompare(b.label));
}

/** Строка агента и его последние 20 слитых задач периода; агента нет — undefined. */
export function agentRating(db: DatabaseSync, agentId: number, filter: RatingFilter = {}): AgentRating | undefined {
  const agent = getAgent(db, agentId);
  if (!agent) return undefined;
  const { groups, facts, ratings } = build(db, { ...filter, role: undefined });
  const key = `agent:${agentId}`;
  const g = groups.get(key) ?? {
    meta: meta(names(db), { agent_id: agentId, engine: agent.engine, model: agent.model ?? "" }),
    all: emptyAcc(),
    by: {},
  };
  const bodyOf = db.prepare("SELECT body FROM tasks WHERE project_id = ? AND id = ?");
  const stars = (f: TaskFact, kind: "owner" | "reviewer"): number | null =>
    ratings.filter((r) => r.project_id === f.project_id && r.task_id === f.task_id && r.by_kind === kind).at(-1)?.stars ?? null;
  const tasks: RatingTask[] = facts
    .filter((f) => f.key === key)
    .reverse()
    .slice(0, RECENT)
    .map((f) => ({
      project_id: f.project_id,
      task_id: f.task_id,
      title: f.title,
      complexity: f.complexity,
      merged: f.merged,
      first_time: f.first_time,
      returns: f.returns,
      summary: summaryOf(String((bodyOf.get(f.project_id, f.task_id) as { body?: unknown } | undefined)?.body ?? "")),
      owner_stars: stars(f, "owner"),
      reviewer_stars: stars(f, "reviewer"),
    }));
  return AgentRatingSchema.parse({ row: toRow(g), tasks });
}
