import type { DatabaseSync } from "node:sqlite";

// Предохранитель очереди проекта (таблица project_fuse): запись есть — сработал, нет — очередь идёт.

export interface ProjectFuse {
  project_id: number;
  /** Причина без имён задач и исполнителей и без чисел: по ней сравниваются сбои. */
  cause: string;
  /** Текст последней паузы с этой причиной. */
  reason: string;
  /** Задачи, упавшие с этой причиной, в порядке паузы. */
  tasks: string[];
  tripped: string;
}

/** Список задач предохранителя из JSON-строки; испорчен — пустой. */
export function parseFuseTasks(raw: unknown): string[] {
  try {
    const v: unknown = JSON.parse(String(raw));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function getFuse(db: DatabaseSync, projectId: number): ProjectFuse | null {
  const r = db.prepare("SELECT project_id, cause, reason, tasks, tripped FROM project_fuse WHERE project_id = ?").get(projectId) as
    | Record<string, unknown>
    | undefined;
  if (!r) return null;
  return {
    project_id: Number(r.project_id),
    cause: String(r.cause),
    reason: String(r.reason),
    tasks: parseFuseTasks(r.tasks),
    tripped: String(r.tripped),
  };
}

/** Записать срабатывание; уже сработал — прежняя запись остаётся (false). */
export function tripFuse(db: DatabaseSync, f: ProjectFuse): boolean {
  const r = db
    .prepare("INSERT INTO project_fuse (project_id, cause, reason, tasks, tripped) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id) DO NOTHING")
    .run(f.project_id, f.cause, f.reason, JSON.stringify(f.tasks), f.tripped);
  return Number(r.changes) > 0;
}

/** Ещё одна задача упала с той же причиной после срабатывания: в список и последней паузой — в reason. */
export function addFuseTask(db: DatabaseSync, projectId: number, taskId: string, reason: string): void {
  const f = getFuse(db, projectId);
  if (!f || f.tasks.includes(taskId)) return;
  db.prepare("UPDATE project_fuse SET tasks = ?, reason = ? WHERE project_id = ?").run(JSON.stringify([...f.tasks, taskId]), reason, projectId);
}

/** Снять предохранитель; возвращает снятую запись или null, если он не срабатывал. */
export function clearFuse(db: DatabaseSync, projectId: number): ProjectFuse | null {
  const f = getFuse(db, projectId);
  if (f) db.prepare("DELETE FROM project_fuse WHERE project_id = ?").run(projectId);
  return f;
}
