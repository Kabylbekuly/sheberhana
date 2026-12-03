import type { DatabaseSync } from "node:sqlite";
import type { Plan } from "@sheberhana/shared";

// Поля роя у плана (миграция 25: plans.parallel, approved_at, swarm_finished). Остальные поля плана — db/plans.ts.

export interface SwarmInfo {
  /** Исполнителей одновременно; 1 — не рой. */
  parallel: number;
  approved_at: string | null;
  swarm_finished: string | null;
}

export function swarmInfo(db: DatabaseSync, planId: number): SwarmInfo {
  const row = db.prepare("SELECT parallel, approved_at, swarm_finished FROM plans WHERE id = ?").get(planId) as
    | { parallel: number | bigint | null; approved_at: string | null; swarm_finished: string | null }
    | undefined;
  return {
    parallel: row?.parallel == null ? 1 : Number(row.parallel),
    approved_at: row?.approved_at ?? null,
    swarm_finished: row?.swarm_finished ?? null,
  };
}

export function setPlanParallel(db: DatabaseSync, planId: number, parallel: number): void {
  db.prepare("UPDATE plans SET parallel = ? WHERE id = ?").run(parallel, planId);
}

export function setPlanApproved(db: DatabaseSync, planId: number, time: string): void {
  db.prepare("UPDATE plans SET approved_at = ? WHERE id = ? AND approved_at IS NULL").run(time, planId);
}

export function setSwarmFinished(db: DatabaseSync, planId: number, time: string): void {
  db.prepare("UPDATE plans SET swarm_finished = ? WHERE id = ? AND swarm_finished IS NULL").run(time, planId);
}

/** Идущие рои: утверждённые планы быстрой задачи с parallel > 1 без swarm_finished; по id. */
export function activeSwarmPlans(db: DatabaseSync, projectId?: number): { id: number; project_id: number; parallel: number }[] {
  let sql = `SELECT id, project_id, parallel FROM plans
     WHERE kind = 'task' AND status = 'approved' AND parallel > 1 AND approved_at IS NOT NULL AND swarm_finished IS NULL`;
  const params: number[] = [];
  if (projectId !== undefined) {
    sql += " AND project_id = ?";
    params.push(projectId);
  }
  sql += " ORDER BY id";
  return (db.prepare(sql).all(...params) as { id: number | bigint; project_id: number | bigint; parallel: number | bigint }[]).map((r) => ({
    id: Number(r.id),
    project_id: Number(r.project_id),
    parallel: Number(r.parallel),
  }));
}

const LIVE_TASK = "t.plan_id = plans.id AND t.project_id = plans.project_id AND t.status <> 'old'";
/** Условие SQL «план утверждён, у него есть задачи (кроме архивных) и все они влиты». */
export const PLAN_ALL_MERGED_SQL = `plans.status = 'approved'
  AND EXISTS (SELECT 1 FROM tasks t WHERE ${LIVE_TASK})
  AND NOT EXISTS (SELECT 1 FROM tasks t WHERE ${LIVE_TASK} AND (t.status <> 'done' OR t.merged IS NULL OR t.merged = ''))`;

/**
 * «Готово»: у утверждённых планов, все задачи которых (кроме архивных) влиты, заполняет swarm_finished
 * временем последней влитой задачи. Одним UPDATE; старые планы догоняются при чтении.
 * Идущий рой не задевается: его главная задача ещё не влита. Без planId — по всем планам.
 */
export function syncPlansFinished(db: DatabaseSync, planId?: number): void {
  db.prepare(
    `UPDATE plans SET swarm_finished = (
       SELECT CASE WHEN length(MAX(t.updated)) = 16 THEN MAX(t.updated) || ':00' ELSE MAX(t.updated) END
       FROM tasks t WHERE ${LIVE_TASK})
     WHERE swarm_finished IS NULL ${planId === undefined ? "" : "AND id = ?"} AND ${PLAN_ALL_MERGED_SQL}`,
  ).run(...(planId === undefined ? [] : [planId]));
}

/** План утверждён и все его задачи (кроме архивных) влиты. */
export function isPlanDone(db: DatabaseSync, planId: number): boolean {
  return db.prepare(`SELECT 1 AS ok FROM plans WHERE id = ? AND ${PLAN_ALL_MERGED_SQL}`).get(planId) !== undefined;
}

/**
 * План с полями роя (необязательные поля API): parallel — только если больше 1;
 * done — утверждён и всё влито (заодно догоняет swarm_finished у старых планов).
 */
export function withSwarmFields<T extends Plan>(db: DatabaseSync, plan: T): T {
  const done = plan.status === "approved" && isPlanDone(db, plan.id);
  if (done) syncPlansFinished(db, plan.id);
  const info = swarmInfo(db, plan.id);
  const out: T = { ...plan };
  if (info.parallel > 1) out.parallel = info.parallel;
  if (info.approved_at) out.approved_at = info.approved_at;
  if (info.swarm_finished) out.swarm_finished = info.swarm_finished;
  if (done) out.done = true;
  return out;
}
