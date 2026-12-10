import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { clearLimitHit, getLimitHit, setLimitHit } from "../db/quota.ts";
import { detectAuthLost } from "../engines/limit.ts";
import type { WorkerCtx } from "./worker-context.ts";
import type { Launch } from "./worker-execute.ts";

// Запуск отказал, потому что слетел вход в подписку (engines/limit.ts detectAuthLost). Это не сбой окружения и не
// лимит со временем сброса: отказ записывается как отказ движка (kind "auth") — задачи на движке откладываются,
// выбор агента его пропускает (окно auth_lost в сводке), Jev и предохранитель такой выход не видят. Снимают отказ
// сводка, увидевшая вход позже отказа (quota/plan-usage.ts), или удачный запуск движка.

/** Сколько держать отказ, если вход не восстановят раньше. */
const AUTH_HOLD_MS = 24 * 3600_000;

/** Отказ по входу: запомнить и вернуть строку причины; не он — null (удачный запуск снимает прежний отказ по входу). */
export function authHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  const { db } = ctx;
  const account = res.accountId ?? DEFAULT_ACCOUNT_ID;
  const auth = detectAuthLost(engine, res.endError);
  if (!auth) {
    if (res.usage && getLimitHit(db, engine, account)?.kind === "auth") clearLimitHit(db, engine, account);
    return null;
  }
  const now = new Date();
  setLimitHit(db, {
    engine,
    ...(res.accountId ? { account_id: res.accountId } : {}),
    text: auth,
    time: nowSecond(now),
    until: nowSecond(new Date(now.getTime() + AUTH_HOLD_MS)),
    until_known: false,
    project_id: ctx.pid,
    task_id: taskId,
    run_id: res.runId,
    agent: ctx.name,
    kind: "auth",
  });
  return `вход в подписку ${engine} слетел — войдите заново (в терминале ${engine}), задачи на ${engine} отложены до входа`;
}
