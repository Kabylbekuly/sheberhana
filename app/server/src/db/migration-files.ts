import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** Миграция из отдельного файла: имя — имя файла без .ts, оно же ключ в schema_migrations. */
export type FileMigration = { name: string; sql: string };

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/** <YYYYMMDD>-<id задачи в нижнем регистре>.ts */
export const MIGRATION_FILE_RE = /^(\d{8}-[a-z0-9][a-z0-9_-]*)\.ts$/;

const require = createRequire(import.meta.url);

/**
 * Читает папку миграций синхронно (openDb синхронный): файлы по шаблону имени,
 * отсортированные по имени. Каждый файл экспортирует `sql` — строку SQL.
 * Нет папки — пустой список.
 */
export function loadFileMigrations(dir: string = MIGRATIONS_DIR): FileMigration[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: FileMigration[] = [];
  for (const file of names.sort()) {
    const m = MIGRATION_FILE_RE.exec(file);
    if (!m) continue;
    const mod = require(path.join(dir, file)) as { sql?: unknown };
    if (typeof mod.sql !== "string" || !mod.sql.trim()) {
      throw new Error(`Файл миграции ${file}: нужен экспорт sql — непустая строка SQL`);
    }
    out.push({ name: m[1]!, sql: mod.sql });
  }
  return out;
}

export const FILE_MIGRATIONS: FileMigration[] = loadFileMigrations();
