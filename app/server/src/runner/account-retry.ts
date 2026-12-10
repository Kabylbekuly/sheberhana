import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import type { Agent, Project, Task } from "@sheberhana/shared";
import { getTask } from "../db/tasks.ts";
import type { EngineAdapter, EngineRole } from "../engines/types.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { accountRefs, selectAccount } from "./account-select.ts";
import type { EngineRun } from "./worker-engine.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { charge, launch, limitHit } from "./worker-execute.ts";
import type { Launch } from "./worker-execute.ts";

// Обход аккаунтов одного движка при отказе (SPR-81): запуск отказал по лимиту или входу — аккаунт этого запуска отмечен,
// той же задаче дают следующий свободный аккаунт ТОГО ЖЕ движка и модели. Только когда аккаунты кончились, отказ
// уходит в прежнюю политику (запасная цепочка / ожидание, fallback.ts) — один раз. Выбор никуда глобально не пишется:
// аккаунт запуска лежит в EngineRun.accountId, в runs.account_id и в EngineJob.accountId.

/**
 * Запуск te с аккаунтом, свободным сейчас (account-select.ts): движок и модель те же. Выбранный default — без поля.
 * Свободного нет: при пустом `tried` запуск идёт как раньше на default (вызывающий уже проверил отказ движка);
 * при непустом (идёт обход) — null: испробованные аккаунты не повторяются.
 */
export function resolveAccount(db: DatabaseSync, te: EngineRun, tried?: ReadonlySet<string>): EngineRun | null {
  const { accountId: _drop, ...base } = te;
  const s = selectAccount(db, te.engine, { model: te.model, ...(tried ? { tried } : {}) });
  if (s.kind === "picked") return s.account_id === DEFAULT_ACCOUNT_ID ? base : { ...base, accountId: s.account_id };
  return tried && tried.size > 0 ? null : base;
}

/** Задача всё ещё за этим исполнителем: в работе (worker) или на его проверке (reviewer). Закрытую, снятую, чужую не повторяем. */
function stillHeld(ctx: WorkerCtx, role: EngineRole, id: string): boolean {
  const t: Task | undefined = getTask(ctx.db, ctx.pid, id);
  if (!t) return false;
  return role === "reviewer" ? t.status === "review" && t.reviewer === ctx.name : t.status === "work" && t.owner === ctx.name;
}

/**
 * launch с обходом аккаунтов. Попытки идут по одной (живой запуск у задачи один, место движка занято вызывающим на весь
 * обход), каждая — отдельный run со своим аккаунтом; рабочая копия, ветка, движок и модель общие. Возвращает итог
 * последней попытки: вызывающий разбирает его как обычно (в том числе зовёт moveOnLimit, когда аккаунты кончились).
 * Расход промежуточных попыток записывается здесь, расход последней — вызывающим.
 */
export async function launchRotating(
  ctx: WorkerCtx,
  role: EngineRole,
  task: Task,
  wt: string,
  te: EngineRun,
  choice: ModelChoice,
  adapter: EngineAdapter,
  proj: Project,
  who: Agent | undefined,
  warn = "",
): Promise<Launch> {
  const { db, board, pid, opts } = ctx;
  const id = task.id;
  const tried = new Set<string>();
  const cap = accountRefs(te.engine).length;
  let pending: Launch | null = null; // отказавшая попытка, чей расход ещё не записан
  let last: Launch | null = null;
  for (;;) {
    const res = await launch(ctx, role, task, wt, te, choice, adapter, proj, who, warn, tried);
    if (res.noAccount) return last ?? res; // испробованные кончились, пока ждали: итог прошлой попытки (расход ему ещё не записан)
    if (pending) charge(ctx, id, role, te.engine, pending);
    pending = null;
    last = res;
    tried.add(res.accountId ?? DEFAULT_ACCOUNT_ID);
    if (ctx.signal.aborted || tried.size >= cap) return res;
    const limit = limitHit(ctx, te.engine, res, id); // отказ записан за аккаунтом ЭТОГО запуска
    if (!limit || !stillHeld(ctx, role, id)) return res;
    const next = selectAccount(db, te.engine, { model: te.model, tried });
    if (next.kind !== "picked") return res; // аккаунты кончились: дальше — прежняя политика, один раз
    pending = res;
    const from = res.accountId ?? DEFAULT_ACCOUNT_ID;
    opts.log(`${id}: ${limit} → аккаунт ${next.account_id}`);
    try {
      board.noteRun(pid, id, "sheber", `аккаунт ${from} отказал (${limit}); продолжаю на аккаунте ${next.account_id} того же движка ${te.engine}, прошлый запуск #${res.runId}`, res.runId);
    } catch {
      /* журнал — справка: переключение из-за записи не отменяем */
    }
  }
}
