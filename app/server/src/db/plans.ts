import type { DatabaseSync } from "node:sqlite";
import { PlanSchema } from "@sheberhana/shared";
import type { Plan, PlanKind, PlanStatus } from "@sheberhana/shared";
import { PLAN_TITLE_MAX, titleFromText } from "../planning/title.ts";

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

export type NewPlan = {
  project_id: number;
  goal: string;
  /** По умолчанию `tasks`. */
  kind?: PlanKind;
  engine: string;
  model?: string;
  max_turns: number;
  created: string;
};

export type PlanPatch = Partial<Pick<Plan, "status" | "run_id" | "model" | "summary" | "questions" | "error" | "file_errors" | "title">> & {
  updated: string;
};

function toPlan(row: Row): Plan {
  const obj: Record<string, unknown> = {
    id: row.id,
    project_id: row.project_id,
    goal: row.goal,
    title: row.title,
    kind: row.kind,
    status: row.status,
    engine: row.engine,
    max_turns: row.max_turns,
    run_id: row.run_id ?? null,
    summary: row.summary,
    questions: row.questions,
    error: row.error,
    file_errors: JSON.parse(row.file_errors as string),
    created: row.created,
    updated: row.updated,
  };
  if (typeof row.model === "string" && row.model !== "") obj.model = row.model;
  return PlanSchema.parse(obj);
}

export function getPlan(db: DatabaseSync, id: number): Plan | undefined {
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(id);
  return row ? toPlan(row) : undefined;
}

export function insertPlan(db: DatabaseSync, plan: NewPlan): Plan {
  const res = db
    .prepare(
      `INSERT INTO plans (project_id, goal, title, kind, status, engine, model, max_turns, created, updated)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
    )
    // пока lead не написал своё, название — первая фраза цели
    .run(plan.project_id, plan.goal, titleFromText(plan.goal) || plan.goal.trim().slice(0, PLAN_TITLE_MAX) || "План", plan.kind ?? "tasks", plan.engine, plan.model ?? null, plan.max_turns, plan.created, plan.created);
  return getPlan(db, Number(res.lastInsertRowid))!;
}

export function listPlans(db: DatabaseSync, projectId: number): Plan[] {
  return db.prepare("SELECT * FROM plans WHERE project_id = ? ORDER BY id DESC").all(projectId).map(toPlan);
}

export function listPlansByStatus(db: DatabaseSync, statuses: PlanStatus[], projectId?: number): Plan[] {
  if (statuses.length === 0) return [];
  let sql = `SELECT * FROM plans WHERE status IN (${statuses.map(() => "?").join(", ")})`;
  const params: SqlValue[] = [...statuses];
  if (projectId !== undefined) {
    sql += " AND project_id = ?";
    params.push(projectId);
  }
  sql += " ORDER BY id DESC";
  return db.prepare(sql).all(...params).map(toPlan);
}

/** Все идущие планы проекта по возрастанию id. */
export function runningPlans(db: DatabaseSync, projectId: number): Plan[] {
  return db.prepare("SELECT * FROM plans WHERE project_id = ? AND status = 'running' ORDER BY id ASC").all(projectId).map(toPlan);
}

/** Самый старый идущий план проекта. */
export function runningPlan(db: DatabaseSync, projectId: number): Plan | undefined {
  const row = db.prepare("SELECT * FROM plans WHERE project_id = ? AND status = 'running' ORDER BY id ASC LIMIT 1").get(projectId);
  return row ? toPlan(row) : undefined;
}

export function updatePlan(db: DatabaseSync, id: number, patch: PlanPatch): Plan {
  const sets: string[] = [];
  const values: SqlValue[] = [];
  for (const col of ["status", "run_id", "model", "summary", "questions", "error", "title"] as const) {
    const v = patch[col];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(col === "model" && v === "" ? null : v);
  }
  if (patch.file_errors !== undefined) {
    sets.push("file_errors = ?");
    values.push(JSON.stringify(patch.file_errors));
  }
  sets.push("updated = ?");
  values.push(patch.updated);
  db.prepare(`UPDATE plans SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  const plan = getPlan(db, id);
  if (!plan) throw new Error(`План ${id} не найден`);
  return plan;
}
