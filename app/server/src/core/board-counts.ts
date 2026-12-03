import type { DatabaseSync } from "node:sqlite";
import type { Task, TaskEventKind } from "@sheberhana/shared";
import { isLimitHold } from "../routing/escalate.ts";

// Счётчики событий журнала задач (task_events) для правил возвратов в core/board.ts.

export function countEvents(db: DatabaseSync, projectId: number, id: string, kind: TaskEventKind): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM task_events WHERE project_id = ? AND task_id = ? AND kind = ?")
    .get(projectId, id, kind) as { n: number | bigint };
  return Number(row.n);
}

/**
 * Id записи «снята с hold» после последней паузы по пределу возвратов (routing/escalate.ts isLimitHold) или 0.
 * Возвраты до неё в предел не идут: владелец разобрал задачу и дал ей новые попытки.
 */
export function limitResumeId(db: DatabaseSync, projectId: number, id: string): number {
  const rows = db
    .prepare(
      `SELECT id, kind, text FROM task_events
       WHERE project_id = ? AND task_id = ? AND kind IN ('hold', 'hold_owner', 'hold_auto', 'resume')
       ORDER BY id`,
    )
    .all(projectId, id) as { id: number | bigint; kind: string; text: string }[];
  let limitHeld = false;
  let at = 0;
  for (const r of rows) {
    if (r.kind === "resume") {
      if (limitHeld) at = Number(r.id);
      limitHeld = false;
    } else {
      limitHeld = r.kind === "hold_auto" && isLimitHold(String(r.text));
    }
  }
  return at;
}

/** Записи этих видов после записи afterId. */
export function countEventsAfter(db: DatabaseSync, projectId: number, id: string, kinds: TaskEventKind[], afterId: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM task_events
       WHERE project_id = ? AND task_id = ? AND id > ? AND kind IN (${kinds.map(() => "?").join(", ")})`,
    )
    .get(projectId, id, afterId, ...kinds) as { n: number | bigint };
  return Number(row.n);
}

/** Сколько прежних возвратов идёт в предел SHEBER_REVIEW_MAX: все (returns) или только после снятия с паузы по пределу. */
export function countedReturns(db: DatabaseSync, projectId: number, task: Task): number {
  const at = limitResumeId(db, projectId, task.id);
  return at === 0 ? task.returns : countEventsAfter(db, projectId, task.id, ["reject", "owner_return"], at);
}
