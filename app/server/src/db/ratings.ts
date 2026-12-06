import type { DatabaseSync, StatementSync } from "node:sqlite";
import { TaskRatingSchema } from "@sheberhana/shared";
import type { RatingByKind, TaskRating } from "@sheberhana/shared";

type Row = Record<string, unknown>;

function toRating(row: Row): TaskRating {
  return TaskRatingSchema.parse({
    id: row.id,
    project_id: row.project_id,
    task_id: row.task_id,
    by_kind: row.by_kind,
    by_name: row.by_name,
    stars: row.stars,
    text: row.text,
    time: row.time,
    agent_id: row.agent_id ?? null,
    engine: row.engine,
    model: row.model,
  });
}

/** Кого оценивают: запуск исполнителя, закрывший задачу. Запусков нет — пусто. */
export interface RatedSubject {
  agent_id: number | null;
  engine: string;
  model: string;
}

// рейтинг зовёт closerRun на каждую слитую задачу периода (сотни раз за ответ главной): запросы готовятся один раз
const closerStmts = new WeakMap<DatabaseSync, { ok: StatementSync; any: StatementSync }>();
const CLOSER_SQL = (ok: boolean) =>
  `SELECT id, agent_id, engine, model FROM runs
   WHERE project_id = ? AND task_id = ? AND role = 'worker'${ok ? " AND status = 'ok'" : ""} AND substr(started, 1, 16) <= ?
   ORDER BY id DESC LIMIT 1`;

/**
 * Последний удачный (status = ok) запуск исполнителя по задаче, начатый не позже `before`
 * (YYYY-MM-DD HH:MM или с секундами; нет — без ограничения). Удачных нет — последний запуск исполнителя.
 */
export function closerRun(
  db: DatabaseSync,
  projectId: number,
  taskId: string,
  before?: string,
): { id: number; agent_id: number | null; engine: string; model: string } | undefined {
  const cut = before ? before.slice(0, 16) : "9999";
  let st = closerStmts.get(db);
  if (!st) {
    st = { ok: db.prepare(CLOSER_SQL(true)), any: db.prepare(CLOSER_SQL(false)) };
    closerStmts.set(db, st);
  }
  const row = st.ok.get(projectId, taskId, cut) ?? st.any.get(projectId, taskId, cut);
  if (!row) return undefined;
  return {
    id: Number(row.id),
    agent_id: row.agent_id === null || row.agent_id === undefined ? null : Number(row.agent_id),
    engine: String(row.engine ?? ""),
    model: row.model === null || row.model === undefined ? "" : String(row.model),
  };
}

export function ratedSubject(db: DatabaseSync, projectId: number, taskId: string): RatedSubject {
  const r = closerRun(db, projectId, taskId);
  return r ? { agent_id: r.agent_id, engine: r.engine, model: r.model } : { agent_id: null, engine: "", model: "" };
}

/** Записать оценку; повторная от того же оценщика по той же задаче заменяет прежнюю. */
export function upsertRating(
  db: DatabaseSync,
  r: {
    project_id: number;
    task_id: string;
    by_kind: RatingByKind;
    by_name: string;
    stars: number;
    text?: string;
    time: string;
  },
): TaskRating {
  const s = ratedSubject(db, r.project_id, r.task_id);
  const row = db
    .prepare(
      `INSERT INTO task_ratings (project_id, task_id, by_kind, by_name, stars, text, time, agent_id, engine, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, task_id, by_kind, by_name) DO UPDATE SET
         stars = excluded.stars, text = excluded.text, time = excluded.time,
         agent_id = excluded.agent_id, engine = excluded.engine, model = excluded.model
       RETURNING *`,
    )
    .get(r.project_id, r.task_id, r.by_kind, r.by_name, r.stars, r.text ?? "", r.time, s.agent_id, s.engine, s.model);
  return toRating(row!);
}

export function listTaskRatings(db: DatabaseSync, projectId: number, taskId: string): TaskRating[] {
  return db
    .prepare("SELECT * FROM task_ratings WHERE project_id = ? AND task_id = ? ORDER BY id")
    .all(projectId, taskId)
    .map(toRating);
}

export function listAllRatings(db: DatabaseSync): TaskRating[] {
  return db.prepare("SELECT * FROM task_ratings ORDER BY id").all().map(toRating);
}
