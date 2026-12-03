import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalBackupStateSchema, type LocalBackupState } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getSetting, setSetting } from "./settings.ts";

export const KEEP_DAILY = 7;
export const KEEP_BEFORE_MIGRATION = 3;

const DAILY_RE = /^sheberhana-(\d{4}-\d{2}-\d{2})\.db$/;
const BEFORE_RE = /^sheberhana-(\d{4}-\d{2}-\d{2})-before-v(\d+)\.db$/;

export function backupDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.SHEBERHANA_BACKUP_DIR;
  return custom && custom.trim() ? path.resolve(custom) : path.join(home, "backups");
}

export function dayStamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Цельная копия базы (без -wal и -shm) в dir/name. Существующий файл не перезаписывается. */
export function backupDb(db: DatabaseSync, dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  if (fs.existsSync(target)) return target;
  const tmp = path.join(dir, `.${name}.tmp`);
  fs.rmSync(tmp, { force: true });
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return target;
}

/** Оставляет keep последних суточных и keepBefore последних копий перед миграцией. */
export function pruneBackups(
  dir: string,
  keep: number = KEEP_DAILY,
  keepBefore: number = KEEP_BEFORE_MIGRATION,
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const daily = names.filter((n) => DAILY_RE.test(n)).sort();
  const before = names
    .filter((n) => BEFORE_RE.test(n))
    .sort((a, b) => {
      const [, da, va] = BEFORE_RE.exec(a)!;
      const [, db_, vb] = BEFORE_RE.exec(b)!;
      return da === db_ ? Number(va) - Number(vb) : da < db_ ? -1 : 1;
    });
  const doomed = [
    ...daily.slice(0, Math.max(0, daily.length - keep)),
    ...before.slice(0, Math.max(0, before.length - keepBefore)),
  ];
  for (const n of doomed) fs.rmSync(path.join(dir, n), { force: true });
  return doomed;
}

const TABLES_READ = ["projects", "tasks", "runs"] as const;

function hasMigrationsTable(d: DatabaseSync): boolean {
  return d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() !== undefined;
}

function migrationsCount(d: DatabaseSync): number {
  return hasMigrationsTable(d) ? Number((d.prepare("SELECT count(*) AS n FROM schema_migrations").get() as { n: number }).n) : 0;
}

/**
 * Проверка копии: открыть только на чтение; PRAGMA integrity_check = ok; число строк schema_migrations как в живой
 * базе; projects, tasks и runs читаются. Возвращает текст ошибки или null, если копия годная.
 */
export function verifyBackup(file: string, live: DatabaseSync): string | null {
  let copy: DatabaseSync | null = null;
  try {
    copy = new DatabaseSync(file, { readOnly: true });
    const rows = copy.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    const bad = rows.map((r) => String(r.integrity_check)).filter((m) => m !== "ok");
    if (rows.length === 0 || bad.length > 0) return `integrity_check: ${bad.slice(0, 3).join("; ") || "пустой ответ"}`;
    const got = migrationsCount(copy);
    const want = migrationsCount(live);
    if (got !== want) return `в копии ${got} миграций, в живой базе ${want}`;
    for (const t of TABLES_READ) copy.prepare(`SELECT count(*) AS n FROM ${t}`).get();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    try {
      copy?.close();
    } catch {
      /* закрыть не вышло — файл всё равно проверен */
    }
  }
}

const STATE_KEY = "backup_local_last";
const STATE_OK_KEY = "backup_local_last_ok";

function readState(db: DatabaseSync, key: string): LocalBackupState | null {
  const raw = getSetting(db, key);
  if (!raw) return null;
  try {
    const p = LocalBackupStateSchema.safeParse(JSON.parse(raw));
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

/** Последняя попытка суточной копии; не было — null. */
export const lastLocalBackup = (db: DatabaseSync): LocalBackupState | null => readState(db, STATE_KEY);
/** Последняя проверенная суточная копия; не было — null. */
export const lastLocalBackupOk = (db: DatabaseSync): LocalBackupState | null => readState(db, STATE_OK_KEY);

function recordState(db: DatabaseSync, s: LocalBackupState): void {
  setSetting(db, STATE_KEY, JSON.stringify(s));
  if (s.ok && s.verified) setSetting(db, STATE_OK_KEY, JSON.stringify(s));
}

const BAD_KEEP = 3;

function pruneBad(dir: string): void {
  try {
    const bad = fs.readdirSync(dir).filter((n) => /^sheberhana-.*\.db\.bad$/.test(n)).sort();
    for (const n of bad.slice(0, Math.max(0, bad.length - BAD_KEEP))) fs.rmSync(path.join(dir, n), { force: true });
  } catch {
    /* папки нет — чистить нечего */
  }
}

/**
 * Суточная копия; если за сегодня уже есть — ничего не делает (null). Новая копия проверяется (verifyBackup) и
 * записывается в состояние: годная — возвращается путь; не прошла — файл переименован в *.bad (в 7 суточных не
 * считается), ошибка записана и брошена наружу.
 */
export function dailyBackup(db: DatabaseSync, dir: string, now: Date = new Date()): string | null {
  const name = `sheberhana-${dayStamp(now)}.db`;
  if (fs.existsSync(path.join(dir, name))) return null;
  const time = nowSecond(now);
  let file: string;
  try {
    file = backupDb(db, dir, name);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordState(db, { time, ok: false, file: name, size: 0, verified: false, error: msg });
    throw err;
  }
  const problem = verifyBackup(file, db);
  if (problem !== null) {
    const badName = `${name}.bad`;
    fs.renameSync(file, path.join(dir, badName));
    recordState(db, { time, ok: false, file: badName, size: fs.statSync(path.join(dir, badName)).size, verified: false, error: problem });
    pruneBad(dir);
    throw new Error(`копия ${name} не прошла проверку и переименована в ${badName}: ${problem}`);
  }
  recordState(db, { time, ok: true, file: name, size: fs.statSync(file).size, verified: true, error: "" });
  pruneBackups(dir);
  return file;
}

/** Копия перед миграцией на версию toVersion. */
export function backupBeforeMigration(
  db: DatabaseSync,
  dir: string,
  toVersion: number,
  now: Date = new Date(),
): string {
  const file = backupDb(db, dir, `sheberhana-${dayStamp(now)}-before-v${toVersion}.db`);
  pruneBackups(dir);
  return file;
}
