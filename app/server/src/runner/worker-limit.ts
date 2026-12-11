import { nowSecond } from "../core/time.ts";
import { usageLine } from "../core/budget.ts";
import { engineLimit, setLimitHit } from "../db/quota.ts";
import { activeEngineFaults, clearEngineFault, markEngineFault } from "../db/engine-faults.ts";
import { getRun, getUsage } from "../db/runs.ts";
import { getTask, updateTask } from "../db/tasks.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import type { EngineEvent } from "@sheberhana/shared";
import type { EngineDenial, EngineRole } from "../engines/types.ts";
import { authHit } from "./auth-hit.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { roundCost } from "./worker-execute.ts";

// Лимиты движка и расход запуска (вынесено из worker-execute.ts).

/**
 * Отказ движка по лимиту или из-за слетевшего входа (runner/auth-hit.ts): запомнить и вернуть строку причины;
 * не отказ — null.
 */
export function limitHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  if (res.limit !== undefined) return res.limit; // уже записан (обход аккаунтов): второй раз не пишем
  res.limit = detectHit(ctx, engine, res, taskId);
  return res.limit;
}

/** Движок отказал: «Unknown model "<id>"». */
const UNKNOWN_MODEL = /Unknown model\s+["']([^"']+)["']/i;
/** На сколько отключается пара движок/модель после отказа «модель не известна». */
const UNKNOWN_MODEL_FAULT_MS = 6 * 3600_000;

function detectHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  const { db } = ctx;
  const found = detectEngineLimit(engine, res.endError);
  if (!found) {
    const unknown = UNKNOWN_MODEL.exec(res.endError)?.[1];
    if (unknown) {
      const now = new Date();
      markEngineFault(db, {
        engine,
        model: unknown,
        reason: `модель ${unknown} не известна движку ${engine} — отключена; проверьте --list-models и вход`,
        until: nowSecond(new Date(now.getTime() + UNKNOWN_MODEL_FAULT_MS)),
      }, now);
    }
    const auth = authHit(ctx, engine, res, taskId);
    // удачный запуск пары (есть usage, отказа нет) снимает её пометку
    if (!auth && !unknown && res.usage) {
      const model = getRun(db, res.runId)?.model;
      // снимаем только свою пометку «модель не известна», чужие (сбой окружения) не трогаем
      const own = model ? activeEngineFaults(db).find((f) => f.engine === engine && f.model === model && f.reason.includes("не известна движку")) : undefined;
      if (model && own) clearEngineFault(db, engine, model);
    }
    return auth;
  }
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

/** Итог одного запуска движка. */
export interface Launch {
  exitCode: number | null;
  usage: Extract<EngineEvent, { type: "usage" }> | null;
  seconds: number;
  endError: string;
  runId: number;
  /** Запуск прерван StuckDetector: причина зацикливания (задача уже на паузе). */
  stuck?: string;
  /** Отказы движка в правах за запуск (EngineJob.onDenials); не было — поля нет. */
  denials?: EngineDenial[];
  /** Аккаунт движка этого запуска; default — поля нет. Отказы и снимки лимита относятся к нему. */
  accountId?: string;
  /** Итог limitHit для этого запуска (считается один раз): строка причины или null; не считали — поля нет. */
  limit?: string | null;
  /** Запуска не было: все аккаунты движка уже испробованы или заняты отказом (обход аккаунтов, account-retry.ts). */
  noAccount?: true;
}

/** Причина возврата задачи при ошибке старта: код и текст ошибки движка (stderr), чтобы он был виден в журнале задачи. */
export function startFailure(engine: string, res: Launch): string {
  const text = res.endError.trim().slice(0, 500);
  return `движок ${engine} не запустился (код ${res.exitCode})${text ? `: ${text}` : ""}`;
}
