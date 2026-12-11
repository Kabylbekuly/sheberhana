import type { DatabaseSync } from "node:sqlite";
import { COMPLEXITY_ORDER, ComplexitySchema, ExamItemStatusSchema, ExamOutcomeSchema, ExamStatusSchema } from "@sheberhana/shared";
import type { Complexity, ExamItem, ExamItemStatus, ExamStatus, ExamSummaryRow } from "@sheberhana/shared";
import { withTx } from "./tx.ts";

// Экзамены моделей: exams — экзамен целиком, exam_items — его задачи с итогом сравнения.

type Row = Record<string, unknown>;

export type ExamRow = {
  id: number;
  project_id: number;
  engine: string;
  model: string;
  size: number;
  complexity: Complexity | null;
  /** Вид работы; у старых экзаменов null. */
  area: string | null;
  /** Серия экзаменов; у старых null. */
  series_id: number | null;
  budget_usd: number;
  status: ExamStatus;
  reason: string;
  started: string;
  finished: string | null;
};

export type NewExamItem = { task_id: string; title: string; complexity: Complexity; merged: string; area?: string | null };

export type NewExam = Omit<ExamRow, "id" | "status" | "reason" | "finished" | "area" | "series_id"> & { area?: string | null; series_id?: number | null } & { items: NewExamItem[] };

/** Итог прогона одной задачи экзамена. */
export type ExamItemResult = Partial<
  Pick<
    ExamItem,
    | "status" | "outcome" | "outcome_text" | "check_ok" | "check_output" | "files_expected" | "files_actual" | "files_matched"
    | "file_match" | "size_ratio" | "passed" | "tokens" | "cost_usd" | "seconds" | "error" | "started" | "finished"
  >
>;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function toExam(r: Row): ExamRow {
  return {
    id: Number(r.id),
    project_id: Number(r.project_id),
    engine: String(r.engine),
    model: String(r.model),
    size: Number(r.size),
    complexity: r.complexity == null ? null : ComplexitySchema.parse(r.complexity),
    area: str(r.area),
    series_id: numOrNull(r.series_id),
    budget_usd: Number(r.budget_usd),
    status: ExamStatusSchema.parse(r.status),
    reason: String(r.reason),
    started: String(r.started),
    finished: str(r.finished),
  };
}

function toItem(r: Row): ExamItem {
  return {
    id: Number(r.id),
    exam_id: Number(r.exam_id),
    task_id: String(r.task_id),
    title: String(r.title),
    complexity: ComplexitySchema.parse(r.complexity),
    area: str(r.area),
    merged: String(r.merged),
    status: ExamItemStatusSchema.parse(r.status),
    outcome: r.outcome == null ? null : ExamOutcomeSchema.parse(r.outcome),
    outcome_text: String(r.outcome_text),
    check_ok: r.check_ok == null ? null : Number(r.check_ok) === 1,
    check_output: String(r.check_output),
    files_expected: Number(r.files_expected),
    files_actual: Number(r.files_actual),
    files_matched: Number(r.files_matched),
    file_match: numOrNull(r.file_match),
    size_ratio: numOrNull(r.size_ratio),
    passed: Number(r.passed) === 1,
    tokens: Number(r.tokens),
    cost_usd: Number(r.cost_usd),
    seconds: Number(r.seconds),
    error: String(r.error),
    started: str(r.started),
    finished: str(r.finished),
  };
}

export function insertExam(db: DatabaseSync, e: NewExam): ExamRow {
  return withTx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO exams (project_id, engine, model, size, complexity, area, series_id, budget_usd, status, started)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(e.project_id, e.engine, e.model, e.size, e.complexity, e.area ?? null, e.series_id ?? null, e.budget_usd, e.started);
    const id = Number(res.lastInsertRowid);
    const ins = db.prepare(
      "INSERT INTO exam_items (exam_id, task_id, title, complexity, area, merged, position) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    e.items.forEach((it, i) => ins.run(id, it.task_id, it.title, it.complexity, it.area ?? null, it.merged, i));
    return getExam(db, id)!;
  });
}

export function getExam(db: DatabaseSync, id: number): ExamRow | undefined {
  const r = db.prepare("SELECT * FROM exams WHERE id = ?").get(id);
  return r ? toExam(r) : undefined;
}

export function listExams(db: DatabaseSync, projectId: number): ExamRow[] {
  return db.prepare("SELECT * FROM exams WHERE project_id = ? ORDER BY id DESC").all(projectId).map(toExam);
}

/** Идущие экзамены всего сервиса (после перезапуска их уже некому вести). */
export function runningExams(db: DatabaseSync): ExamRow[] {
  return db.prepare("SELECT * FROM exams WHERE status = 'running' ORDER BY id").all().map(toExam);
}

export function finishExam(db: DatabaseSync, id: number, status: Exclude<ExamStatus, "running">, finished: string, reason: string): void {
  db.prepare("UPDATE exams SET status = ?, finished = ?, reason = ? WHERE id = ? AND status = 'running'").run(status, finished, reason, id);
}

export function listExamItems(db: DatabaseSync, examId: number): ExamItem[] {
  return db.prepare("SELECT * FROM exam_items WHERE exam_id = ? ORDER BY position").all(examId).map(toItem);
}

const ITEM_FIELDS = [
  "status", "outcome", "outcome_text", "check_ok", "check_output", "files_expected", "files_actual", "files_matched",
  "file_match", "size_ratio", "passed", "tokens", "cost_usd", "seconds", "error", "started", "finished",
] as const;

export function updateExamItem(db: DatabaseSync, id: number, patch: ExamItemResult): void {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const k of ITEM_FIELDS) {
    const v = patch[k];
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    values.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
  }
  if (sets.length === 0) return;
  db.prepare(`UPDATE exam_items SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
}

/** Оставшиеся (ждущие) задачи экзамена — в skipped. */
export function skipPendingItems(db: DatabaseSync, examId: number): void {
  db.prepare("UPDATE exam_items SET status = 'skipped' WHERE exam_id = ? AND status IN ('pending', 'running')").run(examId);
}

export function setItemStatus(db: DatabaseSync, id: number, status: ExamItemStatus): void {
  db.prepare("UPDATE exam_items SET status = ? WHERE id = ?").run(status, id);
}

/** Расход экзамена: сумма по его задачам. */
export function examCost(db: DatabaseSync, examId: number): number {
  const r = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM exam_items WHERE exam_id = ?").get(examId) as { c: number };
  return Math.round(Number(r.c) * 10000) / 10000;
}

/**
 * Сводка «модель × сложность» по прогнанным задачам (done и error; ждущие и пропущенные не считаются):
 * прошло N из M, средняя цена, среднее время. Фильтр — один экзамен или проект; без фильтра — все.
 */
export function examSummary(db: DatabaseSync, filter: { examId?: number; projectId?: number } = {}): ExamSummaryRow[] {
  const where: string[] = ["i.status IN ('done', 'error')"];
  const params: number[] = [];
  if (filter.examId !== undefined) {
    where.push("e.id = ?");
    params.push(filter.examId);
  }
  if (filter.projectId !== undefined) {
    where.push("e.project_id = ?");
    params.push(filter.projectId);
  }
  const rows = db
    .prepare(
      `SELECT e.engine AS engine, e.model AS model, i.complexity AS complexity,
         SUM(i.passed) AS passed, COUNT(*) AS total, AVG(i.cost_usd) AS cost, AVG(i.seconds) AS seconds
       FROM exam_items i JOIN exams e ON e.id = i.exam_id
       WHERE ${where.join(" AND ")}
       GROUP BY e.engine, e.model, i.complexity`,
    )
    .all(...params);
  const order = (c: Complexity) => COMPLEXITY_ORDER.indexOf(c);
  return rows
    .map(
      (r): ExamSummaryRow => ({
        engine: String(r.engine),
        model: String(r.model),
        complexity: ComplexitySchema.parse(r.complexity),
        passed: Number(r.passed),
        total: Number(r.total),
        avg_cost_usd: Math.round(Number(r.cost) * 10000) / 10000,
        avg_seconds: Math.round(Number(r.seconds) * 10) / 10,
      }),
    )
    .sort((a, b) => a.engine.localeCompare(b.engine) || a.model.localeCompare(b.model) || order(a.complexity) - order(b.complexity));
}

export type ExamAreaSummaryRow = {
  area: string;
  engine: string;
  model: string;
  passed: number;
  total: number;
  avg_file_match: number | null;
  avg_cost_usd: number;
  avg_seconds: number;
};

/**
 * Сводка «вид работы × движок × модель» по прогнанным задачам (done и error) проекта.
 * Задачи без area (старые экзамены) не входят.
 */
export function examAreaSummary(db: DatabaseSync, projectId: number): ExamAreaSummaryRow[] {
  const rows = db
    .prepare(
      `SELECT i.area AS area, e.engine AS engine, e.model AS model,
         SUM(i.passed) AS passed, COUNT(*) AS total, AVG(i.file_match) AS fm, AVG(i.cost_usd) AS cost, AVG(i.seconds) AS seconds
       FROM exam_items i JOIN exams e ON e.id = i.exam_id
       WHERE e.project_id = ? AND i.status IN ('done', 'error') AND i.area IS NOT NULL
       GROUP BY i.area, e.engine, e.model`,
    )
    .all(projectId);
  return rows
    .map((r): ExamAreaSummaryRow => ({
      area: String(r.area),
      engine: String(r.engine),
      model: String(r.model),
      passed: Number(r.passed),
      total: Number(r.total),
      avg_file_match: r.fm == null ? null : Math.round(Number(r.fm) * 10000) / 10000,
      avg_cost_usd: Math.round(Number(r.cost) * 10000) / 10000,
      avg_seconds: Math.round(Number(r.seconds) * 10) / 10,
    }))
    .sort((a, b) => a.area.localeCompare(b.area) || a.engine.localeCompare(b.engine) || a.model.localeCompare(b.model));
}
