import fs from "node:fs";
import path from "node:path";
import { every } from "./job.ts";
import type { JobContext, JobHandle } from "./job.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const SERVER_LOG_MAX = 20 * 1024 * 1024;
export const RUN_LOG_MAX_AGE = 30 * DAY;
export const RUN_LOGS_MAX_TOTAL = 2 * 1024 * 1024 * 1024;

/**
 * Лог сервиса больше предела: копия в `.1` (прежний `.1` → `.2`), исходный файл обрезается на месте.
 * Файл открыт launchd на дозапись (O_APPEND), поэтому его нельзя переименовать — только truncate.
 */
export function rotateServerLog(file: string, maxBytes = SERVER_LOG_MAX): boolean {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  if (size <= maxBytes) return false;
  try {
    fs.renameSync(`${file}.1`, `${file}.2`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  fs.copyFileSync(file, `${file}.1`);
  fs.truncateSync(file, 0);
  return true;
}

/** Логи запусков: старше maxAgeMs (по mtime) удаляются; сверх maxTotal — самые старые, пока папка не уложится. Возвращает число удалённых. */
export function pruneRunLogs(dir: string, now: number, maxAgeMs = RUN_LOG_MAX_AGE, maxTotal = RUN_LOGS_MAX_TOTAL): number {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  const files: { file: string; mtime: number; size: number }[] = [];
  for (const name of names) {
    if (!/^run-.*\.log$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile()) files.push({ file, mtime: st.mtimeMs, size: st.size });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  files.sort((a, b) => a.mtime - b.mtime); // старые первыми
  let total = files.reduce((s, f) => s + f.size, 0);
  let removed = 0;
  for (const f of files) {
    if (now - f.mtime <= maxAgeMs && total <= maxTotal) continue;
    try {
      fs.rmSync(f.file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    total -= f.size;
    removed++;
  }
  return removed;
}

/** Раз в час: обрезка `server.log` и чистка `logs/run-*.log`. */
export function start({ home, logError }: JobContext): JobHandle {
  return every(HOUR, () => {
    try {
      rotateServerLog(path.join(home, "server.log"));
    } catch (err) {
      logError("не удалось обрезать server.log", err);
    }
    try {
      pruneRunLogs(path.join(home, "logs"), Date.now());
    } catch (err) {
      logError("не удалось почистить логи запусков", err);
    }
  });
}
