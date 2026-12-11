import { expireMcpRequests } from "../overview/attention-sql.ts";
import { every } from "./job.ts";
import type { JobContext, JobHandle } from "./job.ts";

const TEN_MINUTES = 10 * 60 * 1000;

/** Запросы внешних ИИ старше 72 ч или от архивного проекта истекают (rejected, «истёк»): проверка раз в 10 минут. */
export function start({ db, logError }: JobContext): JobHandle {
  return every(TEN_MINUTES, () => {
    try {
      expireMcpRequests(db);
    } catch (err) {
      logError("не удалось истечь запросы MCP", err);
    }
  });
}
