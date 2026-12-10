import path from "node:path";
import { INDEX_BATCH, indexPending } from "../search/indexer.ts";
import { every } from "./job.ts";
import type { JobContext, JobHandle } from "./job.ts";

const MINUTE = 60 * 1000;

/** Одна порция индексации за тик; пока предыдущий тик не кончился, новый не стартует. */
export function makeTick({ db, home, logError }: JobContext, batch = INDEX_BATCH): () => Promise<number | null> {
  let busy = false;
  return async () => {
    if (busy) return null;
    busy = true;
    try {
      return await indexPending(db, path.join(home, "logs"), { batch, onError: logError });
    } catch (err) {
      logError("индекс поиска: порция не обработана", err);
      return null;
    } finally {
      busy = false;
    }
  };
}

/** Раз в минуту: дозаполнение индекса поиска по запускам и задачам. */
export function start(ctx: JobContext): JobHandle {
  const tick = makeTick(ctx);
  return every(MINUTE, () => {
    void tick();
  });
}
