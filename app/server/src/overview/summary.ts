import type { DatabaseSync } from "node:sqlite";
import { ESTIMATES_ALERT_THRESHOLD, ProjectSummarySchema } from "@sheberhana/shared";
import type { DashboardAgent, ProjectSummary, Runner } from "@sheberhana/shared";
import { nowMinute, nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { estimatesReport, MIN_FOR_PROMPT } from "../planning/estimates.ts";
import { listRoomAttention, withRoomAttention } from "../rooms/attention.ts";
import { listAttention } from "./attention.ts";

// Сводка проекта: четыре вопроса — что ждёт меня, идёт ли работа, куда движемся, сколько стоит.
// Пустой проект — нули, пустые списки и null, без ошибок.

type Row = Record<string, unknown>;

const DAY_MS = 24 * 3600 * 1000;
const TOP = 3;

export function buildSummary(db: DatabaseSync, projectId: number, opts: { runners: Runner[]; now?: Date }): ProjectSummary {
  const now = opts.now ?? new Date();
  const nowSec = nowSecond(now);

  // «ждёт меня» вместе с чатом команды (SPR-43-SERVER-ROOM_ATTENTION), как в /api/dashboard/attention
  const attention = withRoomAttention(
    listAttention(db, { runners: opts.runners, project: projectId, now }),
    listRoomAttention(db, { project: projectId, now }),
  );

  const live: DashboardAgent[] = opts.runners
    .filter((r) => r.alive && r.project_id === projectId)
    .map((r) => ({
      project_id: r.project_id,
      name: r.name,
      task_id: r.task_id,
      idle: r.idle,
      ...(r.agent_id !== undefined ? { agent_id: r.agent_id } : {}),
      ...(r.role !== undefined ? { role: r.role } : {}),
      since: r.since ?? nowSec,
    }));

  // в работе или на паузе дольше 24 часов; самые давние первыми
  const stuckBefore = nowMinute(new Date(now.getTime() - DAY_MS));
  const stuckRows = db
    .prepare(
      `SELECT id, title, status, updated FROM tasks
       WHERE project_id = ? AND status IN ('work', 'hold') AND updated < ?
       ORDER BY updated, id`,
    )
    .all(projectId, stuckBefore) as Row[];

  return ProjectSummarySchema.parse({
    waiting: { count: attention.items.length, top3: attention.items.slice(0, TOP) },
    live,
    stuck: {
      count: stuckRows.length,
      top3: stuckRows.slice(0, TOP).map((r) => ({
        task_id: String(r.id),
        title: String(r.title),
        status: String(r.status),
        updated: String(r.updated),
      })),
    },
    plan: activePlan(db, projectId),
    merged_7d: mergedLast7Days(db, projectId, now),
    ...costs(db, projectId, now),
    estimates_alert: estimatesAlert(db, projectId),
  });
}

/** Утверждённый план с незакрытыми задачами (последний); иначе цель проекта; иначе null. */
function activePlan(db: DatabaseSync, projectId: number): ProjectSummary["plan"] {
  const rows = db
    .prepare(
      `SELECT pl.goal AS goal,
         (SELECT COUNT(*) FROM tasks t WHERE t.project_id = pl.project_id AND t.plan_id = pl.id) AS total,
         (SELECT COUNT(*) FROM tasks t WHERE t.project_id = pl.project_id AND t.plan_id = pl.id AND t.status = 'done') AS done
       FROM plans pl
       WHERE pl.project_id = ? AND pl.status = 'approved' AND pl.kind = 'tasks'
       ORDER BY pl.id DESC`,
    )
    .all(projectId) as Row[];
  const open = rows.find((r) => Number(r.done) < Number(r.total));
  if (open) return { title: String(open.goal).trim(), done: Number(open.done), total: Number(open.total) };
  const goal = (getProject(db, projectId)?.goal ?? "").trim();
  return goal === "" ? null : { title: goal, done: 0, total: 0 };
}

/** Задач, влитых за последние 7 суток (событие merged в журнале; повторы по задаче не считаются). */
function mergedLast7Days(db: DatabaseSync, projectId: number, now: Date): number {
  const since = nowMinute(new Date(now.getTime() - 7 * DAY_MS));
  const row = db
    .prepare("SELECT COUNT(DISTINCT task_id) AS n FROM task_events WHERE project_id = ? AND kind = 'merged' AND time >= ?")
    .get(projectId, since) as Row;
  return Number(row.n);
}

/** Расход запусков: с начала суток и за последние 7 суток (по времени старта запуска). */
function costs(db: DatabaseSync, projectId: number, now: Date): { cost_today: number; cost_7d: number } {
  const today = `${nowSecond(now).slice(0, 10)} 00:00:00`;
  const week = nowSecond(new Date(now.getTime() - 7 * DAY_MS));
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN r.started >= ? THEN u.cost_usd ELSE 0 END), 0) AS today,
              COALESCE(SUM(u.cost_usd), 0) AS week
       FROM runs r JOIN usage u ON u.run_id = r.id
       WHERE r.project_id = ? AND r.started >= ?`,
    )
    .get(today, projectId, week) as Row;
  return { cost_today: Number(row.today), cost_7d: Number(row.week) };
}

/** Точность оценок lead ниже порога (и оценок достаточно, чтобы верить) — тревога; иначе null. */
function estimatesAlert(db: DatabaseSync, projectId: number): ProjectSummary["estimates_alert"] {
  const report = estimatesReport(db, projectId);
  if (!report.overall || report.count < MIN_FOR_PROMPT) return null;
  const share = report.overall.within_30;
  return share < ESTIMATES_ALERT_THRESHOLD ? { share_within_30: share, threshold: ESTIMATES_ALERT_THRESHOLD } : null;
}
