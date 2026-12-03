import path from "node:path";
import { offsiteDue, runOffsite } from "../backup/offsite.ts";
import { backupDir, dailyBackup } from "../db/backup.ts";
import { every } from "./job.ts";
import type { JobContext, JobHandle } from "./job.ts";

const HOUR = 60 * 60 * 1000;

/** Суточная копия базы (проверка раз в час) и, если настроена, копия наружу раз в сутки. */
export function start({ db, home, logError }: JobContext): JobHandle {
  const dir = backupDir(home);
  return every(HOUR, () => {
    try {
      dailyBackup(db, dir, new Date());
      // копия наружу: раз в сутки, если настроена; ошибка записывается и видна на сайте
      if (offsiteDue(db)) void runOffsite(db, { keyFile: path.join(home, "backup-key"), gitDir: path.join(home, "offsite", "git") });
    } catch (err) {
      logError("не удалось сделать суточную копию базы", err);
    }
  });
}
