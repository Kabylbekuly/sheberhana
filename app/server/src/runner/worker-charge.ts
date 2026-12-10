import type { EngineRole } from "../engines/types.ts";
import { usageLine } from "../core/budget.ts";
import { nowSecond } from "../core/time.ts";
import { engineLimit, setLimitHit } from "../db/quota.ts";
import { getUsage } from "../db/runs.ts";
import { getTask, updateTask } from "../db/tasks.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import { authHit } from "./auth-hit.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { roundCost } from "./worker-execute.ts";
import type { Launch } from "./worker-execute.ts";

// Итоги запуска движка: отказ по лимиту или входу (запоминается для выбора движка) и расход в поля задачи.

/**
 * Отказ движка по лимиту или из-за слетевшего входа (runner/auth-hit.ts): запомнить и вернуть строку причины;
 * не отказ — null.
 */
export function limitHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  if (res.limit !== undefined) return res.limit; // уже записан (обход аккаунтов): второй раз не пишем
  res.limit = detectHit(ctx, engine, res, taskId);
  return res.limit;
}

function detectHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  const { db } = ctx;
  const found = detectEngineLimit(engine, res.endError);
  if (!found) return authHit(ctx, engine, res, taskId);
  const now = new Date();
  const known = found.until !== null;
  const until = found.until ?? new Date(now.getTime() + engineLimit(db, engine).window_hours * 3600_000);
  const untilText = nowSecond(until);
  setLimitHit(db, {
    engine,
    ...(res.accountId ? { account_id: res.accountId } : {}),
    text: found.text,
    time: nowSecond(now),
    until: untilText,
    until_known: known,
    project_id: ctx.pid,
    task_id: taskId,
    run_id: res.runId,
    agent: ctx.name,
  });
  const who = res.accountId ? ` (аккаунт ${res.accountId})` : "";
  return `лимит движка ${engine}${who} исчерпан до ${untilText.slice(0, 16)}${known ? "" : " (время сброса не распознано)"}`;
}

/** Расход в поля задачи и запись в журнал. */
export function charge(ctx: WorkerCtx, id: string, role: EngineRole, engine: string, res: Launch): void {
  const { db, board, bus, pid, name } = ctx;
  const what = role === "reviewer" ? "проверки" : "запуска";
  const t = getTask(db, pid, id);
  if (!t) return;
  if (res.usage) {
    const u = res.usage;
    const cost = Math.round((t.cost + u.cost_usd) * 100) / 100;
    const tokens = t.tokens + u.input + u.output + u.cache_read + u.cache_write;
    const nt = updateTask(db, pid, id, { cost, tokens });
    bus.emit({ type: "task.changed", project_id: pid, task: nt });
    const { type: _t, ...rest } = u;
    const line = usageLine(engine, { run_id: 0, ...rest, cost_usd: roundCost(u.cost_usd), cost_source: getUsage(db, res.runId)?.cost_source }, res.seconds);
    board.note(pid, id, name, `расход ${what}: ${line}`, "usage");
  } else {
    board.note(pid, id, name, `расход ${what}: расход неизвестен: движок ${engine} его не сообщил`, "usage");
  }
}
