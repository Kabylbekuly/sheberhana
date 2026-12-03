import { isLanded } from "../core/rules.ts";
import { getTask } from "../db/tasks.ts";
import { STOPPED, Stop } from "./worker-context.ts";
import type { WorkerCtx } from "./worker-context.ts";

// Шаг исполнителя для большой задачи (runner/epic.ts): отдельным модулем, чтобы очередь слияния не тянула
// за собой контекст исполнителя.

/**
 * Исполнитель закрыл подзадачу, и она влилась в ветку родителя последней: родитель ждёт линз — исполнитель
 * запускает их сам и ждёт итога (как линзы своей задачи), затем отдаёт родителя на слияние.
 */
export async function epicAfterDone(ctx: WorkerCtx, id: string, engine: string): Promise<void> {
  const { db, pid, signal, opts } = ctx;
  const task = getTask(db, pid, id);
  if (!task || task.parent_id === undefined || !isLanded(task) || !opts.lenses) return;
  const parent = getTask(db, pid, task.parent_id);
  if (!parent || parent.status !== "done" || !parent.lenses_pending) return;
  const r = await opts.lenses.run(pid, parent.id, { engine, signal });
  if (r.stopped || signal.aborted) throw new Stop(STOPPED);
  if (getTask(db, pid, parent.id)?.status === "done") await opts.onDone?.(parent.id);
}
