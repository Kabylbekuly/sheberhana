import type { DatabaseSync } from "node:sqlite";
import { exitKind } from "../core/event-kind.ts";
import type { ExitKind } from "../core/event-kind.ts";

// Как и почему закончил работу исполнитель (таблица runner_exits, миграция 6).

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

export interface RunnerExit {
  id: number;
  project_id: number;
  name: string;
  agent_id?: number;
  /** YYYY-MM-DD HH:MM:SS */
  time: string;
  kind: ExitKind;
  reason: string;
}

export interface NewRunnerExit {
  project_id: number;
  name: string;
  agent_id?: number | null;
  time: string;
  reason: string;
  /** По умолчанию — exitKind(reason). */
  kind?: ExitKind;
}

function toExit(row: Row): RunnerExit {
  const out: RunnerExit = {
    id: Number(row.id),
    project_id: Number(row.project_id),
    name: String(row.name),
    time: String(row.time),
    kind: row.kind as ExitKind,
    reason: String(row.reason),
  };
  if (row.agent_id !== null && row.agent_id !== undefined) out.agent_id = Number(row.agent_id);
  return out;
}

export function insertRunnerExit(db: DatabaseSync, e: NewRunnerExit): RunnerExit {
  const res = db
    .prepare("INSERT INTO runner_exits (project_id, name, agent_id, time, kind, reason) VALUES (?, ?, ?, ?, ?, ?)")
    .run(e.project_id, e.name, e.agent_id ?? null, e.time, e.kind ?? exitKind(e.reason), e.reason);
  return toExit(db.prepare("SELECT * FROM runner_exits WHERE id = ?").get(Number(res.lastInsertRowid))!);
}

// Новые сначала.
export function listRunnerExits(
  db: DatabaseSync,
  filter: { projectId?: number; kind?: ExitKind; limit?: number } = {},
): RunnerExit[] {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.projectId !== undefined) {
    where.push("project_id = ?");
    params.push(filter.projectId);
  }
  if (filter.kind !== undefined) {
    where.push("kind = ?");
    params.push(filter.kind);
  }
  let sql = "SELECT * FROM runner_exits";
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY id DESC";
  if (filter.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(filter.limit);
  }
  return db.prepare(sql).all(...params).map(toExit);
}
