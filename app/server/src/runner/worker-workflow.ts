import type { Workflow } from "@sheberhana/shared";
import { WORKFLOW_PATH, beforeRunHook, loadWorkflow } from "../core/workflow.ts";
import { getTask } from "../db/tasks.ts";
import { STOPPED, Stop } from "./worker-context.ts";
import type { WorkerCtx } from "./worker-context.ts";

// WORKFLOW.md главной ветки для исполнителя: хук before_run и правила процесса (вынесено из worker-context)

/** Хук before_run (WORKFLOW.md главной ветки) перед агентом: ошибка — журнал и пауза (false), остановка — Stop. */
export async function beforeRun(ctx: WorkerCtx, id: string, wt: string, mainBranch: string): Promise<boolean> {
  const h = await beforeRunHook(ctx.repo, wt, mainBranch, ctx.signal);
  if (ctx.signal.aborted) {
    if (getTask(ctx.db, ctx.pid, id)?.status === "work") ctx.board.release(ctx.pid, id, `исполнитель ${ctx.name} остановлен`);
    throw new Stop(STOPPED);
  }
  if (h) ctx.board.note(ctx.pid, id, "sheber", h.note);
  if (h && !h.ok) ctx.board.hold(ctx.pid, id, h.hold, "auto");
  return h?.ok ?? true;
}

/** Правила процесса из главной ветки; ошибки разбора и чтения — в журнал, без паузы. */
export async function taskWorkflow(ctx: WorkerCtx, id: string, mainBranch: string): Promise<Workflow | null> {
  try {
    const parsed = await loadWorkflow(ctx.repo, mainBranch);
    if (parsed && parsed.errors.length > 0) ctx.opts.log(`${id}: ${WORKFLOW_PATH} с ошибками разбора: ${parsed.errors.join("; ")}`);
    return parsed?.workflow ?? null;
  } catch (e) {
    ctx.opts.log(`${id}: не удалось прочитать ${WORKFLOW_PATH}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
