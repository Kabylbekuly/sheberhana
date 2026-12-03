import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { DashboardSchema, kbBodyIsBlank } from "@sheberhana/shared";
import type {
  Dashboard,
  DashboardAgent,
  DashboardProject,
  LastEvent,
  ProjectState,
  Runner,
  TaskCounts,
  TaskEventKind,
  UsageAmount,
} from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { nowSecond } from "../core/time.ts";

// Обзор проектов для панели. Весь обзор — 4 запроса к базе, независимо от числа проектов и задач:
// 1) список неотключённых проектов; 2) счётчики задач GROUP BY (project_id, status);
// 3) расход сегодня/всего GROUP BY project_id; 4) последнее событие журнала по проекту.
// Живые исполнители и «ждёт меня» приходят параметрами.

type Row = Record<string, unknown>;

const TOKENS = "(u.input + u.output + u.cache_read + u.cache_write)";

function zeroCounts(): TaskCounts {
  return { draft: 0, new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 };
}

function zeroUsage(): UsageAmount {
  return { cost_usd: 0, tokens: 0 };
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

// Время журнала — до минуты; в ответе нужны секунды.
function sec(time: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time) ? `${time}:00` : time;
}

/** Счётчики задач по всем проектам — один запрос. Проекта без задач в карте нет: брать нули. */
export function countsByProject(db: DatabaseSync): Map<number, TaskCounts> {
  const out = new Map<number, TaskCounts>();
  const rows = db
    .prepare("SELECT project_id, status, COUNT(*) AS n FROM tasks GROUP BY project_id, status")
    .all() as Row[];
  for (const r of rows) {
    const pid = Number(r.project_id);
    let counts = out.get(pid);
    if (!counts) {
      counts = zeroCounts();
      out.set(pid, counts);
    }
    const status = str(r.status);
    if (status in counts) counts[status as keyof TaskCounts] = Number(r.n);
  }
  return out;
}

/**
 * Страницы базы знаний с текстом по проектам (без корзины) — один запрос. Стартовые страницы с одними
 * комментариями-подсказками не считаются. Проекта без таких страниц в карте нет: брать 0.
 */
export function kbPagesByProject(db: DatabaseSync): Map<number, number> {
  const out = new Map<number, number>();
  const rows = db.prepare("SELECT project_id, body FROM kb_pages WHERE deleted IS NULL").all() as Row[];
  for (const r of rows) {
    if (kbBodyIsBlank(str(r.body))) continue;
    const pid = Number(r.project_id);
    out.set(pid, (out.get(pid) ?? 0) + 1);
  }
  return out;
}

/** Число агентов в сервисе (агенты общие для всех проектов). */
export function agentCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM agents WHERE archived_at IS NULL").get() as Row | undefined;
  return Number(row?.n ?? 0);
}

/** Расход по проектам: сегодня (запуски с `started >= since`) и всего — один запрос. */
export function usageByProject(db: DatabaseSync, since: string): Map<number, { today: UsageAmount; total: UsageAmount }> {
  const out = new Map<number, { today: UsageAmount; total: UsageAmount }>();
  const rows = db
    .prepare(
      `SELECT r.project_id,
         COALESCE(SUM(u.cost_usd), 0) AS cost_total,
         COALESCE(SUM(${TOKENS}), 0) AS tokens_total,
         COALESCE(SUM(CASE WHEN r.started >= ? THEN u.cost_usd ELSE 0 END), 0) AS cost_today,
         COALESCE(SUM(CASE WHEN r.started >= ? THEN ${TOKENS} ELSE 0 END), 0) AS tokens_today
       FROM runs r JOIN usage u ON u.run_id = r.id
       GROUP BY r.project_id`,
    )
    .all(since, since) as Row[];
  for (const r of rows) {
    out.set(Number(r.project_id), {
      today: { cost_usd: Number(r.cost_today), tokens: Number(r.tokens_today) },
      total: { cost_usd: Number(r.cost_total), tokens: Number(r.tokens_total) },
    });
  }
  return out;
}

/** Последнее событие журнала каждого проекта (максимальный id) — один запрос. */
export function lastEventByProject(db: DatabaseSync): Map<number, LastEvent> {
  const out = new Map<number, LastEvent>();
  const rows = db
    .prepare(
      `SELECT e.project_id, e.task_id, e.time, e.who, e.text, e.kind
       FROM task_events e
       JOIN (SELECT project_id, MAX(id) AS id FROM task_events GROUP BY project_id) m ON m.id = e.id`,
    )
    .all() as Row[];
  for (const r of rows) {
    const text = str(r.text);
    const who = str(r.who);
    const kind: TaskEventKind = str(r.kind) !== "" ? (str(r.kind) as TaskEventKind) : eventKind(text, who);
    const taskId = str(r.task_id);
    out.set(Number(r.project_id), {
      time: sec(str(r.time)),
      kind,
      who,
      text,
      task_id: taskId === "" ? null : taskId,
    });
  }
  return out;
}

/** Состояние проекта: ошибка (нет папки) → работает (есть живые агенты) → ждёт меня → отдыхает. */
export function projectState(p: { pathExists: boolean; agents: number; waiting: number }): ProjectState {
  if (!p.pathExists) return "error";
  if (p.agents > 0) return "working";
  if (p.waiting > 0) return "waiting";
  return "idle";
}

const STATE_ORDER: Record<ProjectState, number> = { waiting: 0, working: 1, idle: 2, error: 3 };

export function buildDashboard(
  db: DatabaseSync,
  opts: { runners: Runner[]; waiting: Map<number, number>; pathExists?: (p: string) => boolean; now?: Date },
): Dashboard {
  const now = opts.now ?? new Date();
  const nowSec = nowSecond(now);
  const since = `${nowSec.slice(0, 10)} 00:00:00`;
  const pathExists = opts.pathExists ?? ((p: string) => fs.existsSync(p));

  const projects = db.prepare("SELECT id, name, path FROM projects WHERE archived = 0").all() as Row[];
  const counts = countsByProject(db);
  const usage = usageByProject(db, since);
  const lastEvents = lastEventByProject(db);

  const agentsBy = new Map<number, DashboardAgent[]>();
  for (const r of opts.runners) {
    if (!r.alive) continue;
    const agent: DashboardAgent = {
      project_id: r.project_id,
      name: r.name,
      task_id: r.task_id,
      idle: r.idle,
      since: r.since ?? nowSec,
    };
    if (r.agent_id !== undefined) agent.agent_id = r.agent_id;
    if (r.role !== undefined) agent.role = r.role;
    const list = agentsBy.get(r.project_id) ?? [];
    list.push(agent);
    agentsBy.set(r.project_id, list);
  }

  const list: DashboardProject[] = projects.map((row) => {
    const id = Number(row.id);
    const path = str(row.path);
    const exists = pathExists(path);
    const agents = agentsBy.get(id) ?? [];
    const waiting = opts.waiting.get(id) ?? 0;
    const u = usage.get(id);
    return {
      id,
      name: str(row.name),
      path,
      state: projectState({ pathExists: exists, agents: agents.length, waiting }),
      path_exists: exists,
      counts: counts.get(id) ?? zeroCounts(),
      agents,
      waiting,
      usage_today: u ? u.today : zeroUsage(),
      usage_total: u ? u.total : zeroUsage(),
      last_event: lastEvents.get(id) ?? null,
    };
  });

  list.sort((a, b) => {
    const s = STATE_ORDER[a.state] - STATE_ORDER[b.state];
    if (s !== 0) return s;
    const ta = a.last_event?.time ?? "";
    const tb = b.last_event?.time ?? "";
    if (ta !== tb) return ta < tb ? 1 : -1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const totals = {
    projects: list.length,
    working: 0,
    waiting: 0,
    idle: 0,
    error: 0,
    agents: 0,
    usage_today: zeroUsage(),
  };
  for (const p of list) {
    totals[p.state] += 1;
    totals.agents += p.agents.length;
    totals.usage_today.cost_usd += p.usage_today.cost_usd;
    totals.usage_today.tokens += p.usage_today.tokens;
  }

  return DashboardSchema.parse({ projects: list, totals });
}
