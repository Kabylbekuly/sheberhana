import type { DatabaseSync } from "node:sqlite";
import { ExamSeriesStatusSchema } from "@sheberhana/shared";
import type { ExamSeriesStatus } from "@sheberhana/shared";

// Серии экзаменов: exam_series — серия целиком, экзамены серии — exams.series_id.

type Row = Record<string, unknown>;

export type SeriesModel = { engine: string; model: string };

export type ExamSeriesRow = {
  id: number;
  project_id: number;
  models: SeriesModel[];
  areas: string[];
  size: number;
  budget_usd: number;
  status: ExamSeriesStatus;
  reason: string;
  started: string;
  finished: string | null;
};

export type NewExamSeries = Pick<ExamSeriesRow, "project_id" | "models" | "areas" | "size" | "budget_usd" | "started">;

/** Битый JSON в колонке — ошибка чтения, а не пустой состав: серия с неизвестным составом не должна выглядеть пустой. */
function jsonArray(raw: unknown, what: string): unknown[] {
  const v: unknown = JSON.parse(String(raw));
  if (!Array.isArray(v)) throw new Error(`exam_series.${what}: не массив`);
  return v;
}

function toSeries(r: Row): ExamSeriesRow {
  return {
    id: Number(r.id),
    project_id: Number(r.project_id),
    models: jsonArray(r.models, "models").map((m) => {
      const o = m as Partial<SeriesModel>;
      return { engine: String(o.engine), model: String(o.model) };
    }),
    areas: jsonArray(r.areas, "areas").map(String),
    size: Number(r.size),
    budget_usd: Number(r.budget_usd),
    status: ExamSeriesStatusSchema.parse(r.status),
    reason: String(r.reason),
    started: String(r.started),
    finished: r.finished == null ? null : String(r.finished),
  };
}

export function insertExamSeries(db: DatabaseSync, s: NewExamSeries): ExamSeriesRow {
  const res = db
    .prepare("INSERT INTO exam_series (project_id, models, areas, size, budget_usd, status, started) VALUES (?, ?, ?, ?, ?, 'running', ?)")
    .run(s.project_id, JSON.stringify(s.models), JSON.stringify(s.areas), s.size, s.budget_usd, s.started);
  return getExamSeries(db, Number(res.lastInsertRowid))!;
}

export function getExamSeries(db: DatabaseSync, id: number): ExamSeriesRow | undefined {
  const r = db.prepare("SELECT * FROM exam_series WHERE id = ?").get(id);
  return r ? toSeries(r) : undefined;
}

export function listExamSeries(db: DatabaseSync, projectId: number): ExamSeriesRow[] {
  return db.prepare("SELECT * FROM exam_series WHERE project_id = ? ORDER BY id DESC").all(projectId).map(toSeries);
}

/** Идущие серии всего сервиса (после перезапуска их некому вести). */
export function runningExamSeries(db: DatabaseSync): ExamSeriesRow[] {
  return db.prepare("SELECT * FROM exam_series WHERE status = 'running' ORDER BY id").all().map(toSeries);
}

/** Закрыть серию; уже закрытая не меняется (причина остановки владельцем не затирается). */
export function finishExamSeries(
  db: DatabaseSync,
  id: number,
  status: Exclude<ExamSeriesStatus, "running">,
  finished: string,
  reason: string,
): void {
  db.prepare("UPDATE exam_series SET status = ?, finished = ?, reason = ? WHERE id = ? AND status = 'running'").run(status, finished, reason, id);
}

export function linkExam(db: DatabaseSync, seriesId: number, examId: number): void {
  db.prepare("UPDATE exams SET series_id = ? WHERE id = ?").run(seriesId, examId);
}

export function seriesExamIds(db: DatabaseSync, seriesId: number): number[] {
  return db
    .prepare("SELECT id FROM exams WHERE series_id = ? ORDER BY id")
    .all(seriesId)
    .map((r) => Number(r.id));
}

/** Расход серии: сумма по задачам всех её экзаменов (как examCost, до 4 знаков). */
export function seriesCost(db: DatabaseSync, seriesId: number): number {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(i.cost_usd), 0) AS c
       FROM exam_items i JOIN exams e ON e.id = i.exam_id
       WHERE e.series_id = ?`,
    )
    .get(seriesId) as { c: number };
  return Math.round(Number(r.c) * 10000) / 10000;
}
