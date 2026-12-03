import { reconcileDue, reconcileUsage } from "../quota/reconcile.ts";
import { every } from "./job.ts";
import type { JobContext, JobHandle } from "./job.ts";

const HOUR = 60 * 60 * 1000;

/** Сверка расхода с ccusage раз в сутки: проверка каждый час, запуск — если сегодня ещё не сверяли; нет ccusage — ничего. */
export function start({ db, logError }: JobContext): JobHandle {
  // день последней попытки: без расхода за неделю сверка строк не пишет, и reconcileDue звал бы ccusage каждый час
  let tried = "";
  return every(HOUR, () => {
    const today = new Date().toDateString();
    if (tried === today || !reconcileDue(db)) return;
    tried = today;
    reconcileUsage(db).catch((err: unknown) => logError("не удалось сверить расход с ccusage", err));
  });
}
