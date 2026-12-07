import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { backupBeforeMigration, backupDir } from "./backup.ts";
import { MIGRATIONS } from "./migrations.ts";
import type { Migration } from "./migrations.ts";
import { FILE_MIGRATIONS, loadFileMigrations } from "./migration-files.ts";
import type { FileMigration } from "./migration-files.ts";
import { fillCardGaps, forgetTaskColumns } from "./tasks.ts";

export type { Migration, FileMigration };
export { MIGRATIONS, FILE_MIGRATIONS, loadFileMigrations };

/** Номер схемы, до которого доводит базу эта программа: старые миграции + файловые. */
export const LATEST_SCHEMA_VERSION = MIGRATIONS.length + FILE_MIGRATIONS.length;

function legacyVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

function hasMigrationsTable(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() !== undefined;
}

/** Имена применённых файловых миграций (по имени). */
export function appliedFileMigrations(db: DatabaseSync): string[] {
  if (!hasMigrationsTable(db)) return [];
  const rows = db.prepare("SELECT name FROM schema_migrations ORDER BY name").all() as { name: string }[];
  return rows.map((r) => r.name);
}

/** Номер схемы: PRAGMA user_version (старые миграции) + число применённых файловых. */
export function schemaVersion(db: DatabaseSync): number {
  return legacyVersion(db) + appliedFileMigrations(db).length;
}

/** Файловые миграции, которые ещё не применены к базе. */
export function pendingFileMigrations(db: DatabaseSync, files: FileMigration[] = FILE_MIGRATIONS): FileMigration[] {
  const done = new Set(appliedFileMigrations(db));
  return files.filter((f) => !done.has(f.name));
}

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * Применяет старые миграции (по PRAGMA user_version), затем — если старые применены все —
 * файловые из db/migrations/ (по таблице schema_migrations, в порядке имени файла).
 * Возвращает from/to в номерах старых миграций (user_version), они больше не растут.
 */
export function migrate(
  db: DatabaseSync,
  migrations: Migration[] = MIGRATIONS,
  files: FileMigration[] = FILE_MIGRATIONS,
): { from: number; to: number } {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  sorted.forEach((m, i) => {
    if (!Number.isInteger(m.version) || m.version !== i + 1) {
      throw new Error(
        `Миграции должны идти подряд с 1 без повторов: ожидался номер ${i + 1}, найден ${m.version} («${m.name}»)`,
      );
    }
  });
  const latest = sorted.length;
  const from = legacyVersion(db);
  if (from > latest) {
    throw new Error(
      `Версия схемы базы (${from}) больше известной этой версии программы (${latest}): база создана более новой версией`,
    );
  }
  const names = [...files].map((f) => f.name).sort();
  if (new Set(names).size !== names.length) throw new Error("Повторяющиеся имена файловых миграций");
  const known = new Set(names);
  const unknown = appliedFileMigrations(db).filter((n) => !known.has(n));
  if (unknown.length) {
    throw new Error(
      `В базе применены миграции, неизвестные этой версии программы (${unknown.join(", ")}): база создана более новой версией`,
    );
  }
  for (const m of sorted) {
    if (m.version <= from) continue;
    db.exec("BEGIN");
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  const to = legacyVersion(db);
  // Файловые миграции рассчитаны на полную старую схему: на частичной (тесты старых шагов) не применяются.
  if (to >= MIGRATIONS.length) {
    db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const pending = pendingFileMigrations(db, [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
    for (const f of pending) {
      db.exec("BEGIN");
      try {
        db.exec(f.sql);
        db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(f.name, nowStamp());
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw new Error(`Файловая миграция ${f.name} не применилась: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
    }
  }
  // схема могла поменяться: списки задач заново прочитают столбцы tasks
  forgetTaskColumns(db);
  return { from, to };
}

/**
 * Снимок свежей базы в памяти после всех миграций: первое `openDb(":memory:")` в процессе проигрывает миграции
 * (~30 мс), следующие загружают копию снимка (deserialize) — схема и данные те же, память у каждой своя.
 * Ключ — число миграций: если списки поменялись, снимок не подходит и снимается заново.
 */
let memorySnapshot: { key: string; bytes: Uint8Array } | null = null;

function snapshotKey(): string {
  return `${MIGRATIONS.length}:${FILE_MIGRATIONS.map((f) => f.name).join(",")}`;
}

/** Снимок доступен: Node с serialize/deserialize (24.16+). На старом Node — прежний путь через миграции. */
function canSnapshot(db: DatabaseSync): boolean {
  const d = db as unknown as { serialize?: unknown; deserialize?: unknown };
  return typeof d.serialize === "function" && typeof d.deserialize === "function";
}

/** Сбросить снимок (тесты: проверить путь первого открытия). */
export function forgetMemorySnapshot(): void {
  memorySnapshot = null;
}

/** Есть ли годный снимок: следующее `openDb(":memory:")` возьмёт копию, а не проиграет миграции. */
export function hasMemorySnapshot(): boolean {
  return memorySnapshot?.key === snapshotKey();
}

export function openDb(
  path: string,
  opts: { backupDir?: string; log?: (msg: string) => void; migrationFiles?: FileMigration[] } = {},
): DatabaseSync {
  const files = opts.migrationFiles ?? FILE_MIGRATIONS;
  const db = new DatabaseSync(path);
  // копия снимка — только для памяти и штатного набора миграций; свои migrationFiles (тесты миграций) — прежним путём
  const snapshotable = path === ":memory:" && files === FILE_MIGRATIONS && canSnapshot(db);
  if (snapshotable && memorySnapshot?.key === snapshotKey()) {
    try {
      db.deserialize(memorySnapshot.bytes);
      db.exec("PRAGMA foreign_keys = ON");
    } catch (err) {
      db.close();
      throw err;
    }
    return db;
  }
  try {
    db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    const legacy = legacyVersion(db);
    const pending = legacy < MIGRATIONS.length || pendingFileMigrations(db, files).length > 0;
    // Существующая непустая база, которой предстоит миграция (старая или файловая): сначала копия.
    if (path !== ":memory:" && legacy > 0 && pending) {
      try {
        backupBeforeMigration(db, opts.backupDir ?? backupDir(dirname(path)), MIGRATIONS.length + files.length);
      } catch (err) {
        (opts.log ?? console.error)(`sheberhana: не удалось сделать копию перед миграцией: ${String(err)}`);
      }
    }
    migrate(db, MIGRATIONS, files);
    // отметка «карточка не заполнена» старых задач (миграция card_gaps) — один раз, дальше пусто
    fillCardGaps(db);
    if (snapshotable) memorySnapshot = { key: snapshotKey(), bytes: db.serialize() };
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
