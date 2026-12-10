import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getRun } from "../db/runs.ts";
import { getTask, getTaskDetail } from "../db/tasks.ts";
import { upsertRunDoc } from "../db/run-search.ts";
import { buildRunDoc, buildTaskDoc } from "./run-document.ts";

/**
 * Наполнение индекса поиска по запускам. Сбой одного документа не бросается наружу:
 * функции возвращают false и сообщают о причине в `onError` (лог сервиса).
 */

export const INDEX_BATCH = 20;

export type IndexError = (message: string, err: unknown) => void;

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Журнал запуска: нет файла или не читается — пустой текст и mtime 0. */
async function readLog(file: string): Promise<{ text: string; mtime: number }> {
  try {
    const [text, st] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
    return { text, mtime: Math.floor(st.mtimeMs / 1000) };
  } catch {
    return { text: "", mtime: 0 };
  }
}

/** Секунды Unix для «YYYY-MM-DD HH:MM[:SS]» по местному времени — теми же средствами SQLite, что и сверка в indexPending. */
function taskStamp(db: DatabaseSync, updated: string): number {
  const r = db.prepare("SELECT CAST(strftime('%s', ?, 'utc') AS INTEGER) AS s").get(updated) as { s: number | null };
  return r.s ?? 0;
}

/** Запуск → документ. Незавершённый запуск не индексируется (его проиндексирует завершение). */
export async function indexRun(db: DatabaseSync, logsDir: string, runId: number, onError?: IndexError): Promise<boolean> {
  try {
    const run = getRun(db, runId);
    if (!run || run.status === "running") return false;
    const task = run.task_id ? getTask(db, run.project_id, run.task_id) ?? null : null;
    const log = logsDir ? await readLog(path.join(logsDir, `run-${runId}.log`)) : { text: "", mtime: 0 };
    const doc = buildRunDoc({ run, task, logText: log.text });
    upsertRunDoc(db, {
      projectId: run.project_id,
      kind: "run",
      ref: String(run.id),
      taskId: run.task_id ?? null,
      title: doc.title,
      status: run.status,
      files: doc.files,
      body: doc.body,
      outcome: doc.outcome,
      at: doc.at,
      sourceMtime: log.mtime,
    });
    return true;
  } catch (err) {
    onError?.(`индекс поиска: запуск ${runId} не записан: ${msg(err)}`, err);
    return false;
  }
}

/** Задача → документ (заголовок, «Цель», «Итог»). */
export async function indexTask(db: DatabaseSync, projectId: number, taskId: string, onError?: IndexError): Promise<boolean> {
  try {
    const task = getTaskDetail(db, projectId, taskId);
    if (!task) return false;
    const doc = buildTaskDoc(task);
    upsertRunDoc(db, {
      projectId,
      kind: "task",
      ref: task.id,
      taskId: task.id,
      title: doc.title,
      status: task.status,
      files: doc.files,
      body: doc.body,
      outcome: doc.outcome,
      at: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(doc.at) ? `${doc.at}:00` : doc.at, // схема результата требует секунды
      sourceMtime: taskStamp(db, task.updated),
    });
    return true;
  } catch (err) {
    onError?.(`индекс поиска: задача ${taskId} не записана: ${msg(err)}`, err);
    return false;
  }
}

const PENDING_RUNS = `FROM runs r
  WHERE r.status != 'running'
    AND NOT EXISTS (SELECT 1 FROM run_docs d WHERE d.project_id = r.project_id AND d.kind = 'run' AND d.ref = CAST(r.id AS TEXT))`;

const PENDING_TASKS = `FROM tasks t
  WHERE NOT EXISTS (
    SELECT 1 FROM run_docs d
    WHERE d.project_id = t.project_id AND d.kind = 'task' AND d.ref = t.id
      AND d.source_mtime >= COALESCE(CAST(strftime('%s', t.updated, 'utc') AS INTEGER), 0))`;

function count(db: DatabaseSync, sql: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n ${sql}`).get() as { n: number }).n;
}

/** Сколько запусков и задач ещё не в индексе или с устаревшим документом. */
export function pendingCount(db: DatabaseSync): number {
  return count(db, PENDING_RUNS) + count(db, PENDING_TASKS);
}

const yieldLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * Одна порция: не больше `batch` документов, новые сначала (сперва запуски по номеру, затем задачи по времени).
 * Между документами отдаёт цикл событий. Возвращает, сколько ещё осталось.
 */
export async function indexPending(
  db: DatabaseSync,
  logsDir: string,
  opts: { batch?: number; onError?: IndexError } = {},
): Promise<number> {
  const batch = Math.max(1, Math.floor(opts.batch ?? INDEX_BATCH));
  const runs = db.prepare(`SELECT r.id AS id ${PENDING_RUNS} ORDER BY r.id DESC LIMIT ?`).all(batch) as { id: number }[];
  for (const r of runs) {
    await indexRun(db, logsDir, r.id, opts.onError);
    await yieldLoop();
  }
  const room = batch - runs.length;
  if (room > 0) {
    const tasks = db
      .prepare(`SELECT t.project_id AS pid, t.id AS id ${PENDING_TASKS} ORDER BY t.updated DESC LIMIT ?`)
      .all(room) as { pid: number; id: string }[];
    for (const t of tasks) {
      await indexTask(db, t.pid, t.id, opts.onError);
      await yieldLoop();
    }
  }
  return pendingCount(db);
}
