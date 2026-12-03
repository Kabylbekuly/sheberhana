import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  FILE_MIGRATIONS,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  appliedFileMigrations,
  loadFileMigrations,
  migrate,
  openDb,
  schemaVersion,
} from "../src/db/index.ts";
import { MIGRATIONS_DIR, MIGRATION_FILE_RE } from "../src/db/migration-files.ts";
import { getProjectByPath } from "../src/db/projects.ts";

const LEGACY = MIGRATIONS.length;

function tmp(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeMigration(dir: string, name: string, sql: string): void {
  fs.writeFileSync(path.join(dir, `${name}.ts`), `export const sql = ${JSON.stringify(sql)};\n`);
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

test("файловые миграции: применяются по порядку имени, повторный запуск ничего не делает", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-");
  // вторая по имени зависит от первой; пишем в обратном порядке — порядок задаёт имя файла
  writeMigration(dir, "20261202-spr-2-b", "ALTER TABLE m_demo ADD COLUMN b TEXT NOT NULL DEFAULT 'x';");
  writeMigration(dir, "20261201-spr-1-a", "CREATE TABLE m_demo (a INTEGER);");
  fs.writeFileSync(path.join(dir, "README.md"), "не миграция");
  fs.writeFileSync(path.join(dir, "notes.ts"), "export const sql = 'DROP TABLE projects;';");
  const files = loadFileMigrations(dir);
  assert.deepEqual(
    files.map((f) => f.name),
    ["20261201-spr-1-a", "20261202-spr-2-b"],
  );

  const db = openDb(":memory:", { migrationFiles: files });
  assert.deepEqual(columns(db, "m_demo"), ["a", "b"]);
  assert.deepEqual(appliedFileMigrations(db), ["20261201-spr-1-a", "20261202-spr-2-b"]);
  assert.equal(schemaVersion(db), LEGACY + 2);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, LEGACY);

  const before = db.prepare("SELECT name, applied_at FROM schema_migrations ORDER BY name").all();
  assert.deepEqual(migrate(db, MIGRATIONS, files), { from: LEGACY, to: LEGACY });
  assert.deepEqual(migrate(db, MIGRATIONS, files), { from: LEGACY, to: LEGACY });
  assert.deepEqual(db.prepare("SELECT name, applied_at FROM schema_migrations ORDER BY name").all(), before);
  assert.equal(schemaVersion(db), LEGACY + 2);
  db.close();
});

test("база, созданная до файловых миграций (user_version старых), открывается и получает их; копия перед миграцией", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-old-");
  const file = path.join(dir, "sheberhana.db");
  const old = new DatabaseSync(file);
  migrate(old, MIGRATIONS, []);
  old.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", "2026-11-29 00:00");
  // старая программа таблицы schema_migrations не знала
  old.exec("DROP TABLE schema_migrations");
  old.close();

  const mdir = path.join(dir, "migrations");
  fs.mkdirSync(mdir);
  writeMigration(mdir, "20261201-spr-1-a", "ALTER TABLE projects ADD COLUMN m_flag INTEGER NOT NULL DEFAULT 0;");
  const backups = path.join(dir, "backups");
  const db = openDb(file, { backupDir: backups, migrationFiles: loadFileMigrations(mdir) });
  assert.equal(schemaVersion(db), LEGACY + 1);
  assert.ok(columns(db, "projects").includes("m_flag"));
  assert.equal(getProjectByPath(db, "/old")!.name, "old");
  db.close();
  const names = fs.readdirSync(backups);
  assert.equal(names.length, 1);
  assert.match(names[0]!, new RegExp(`^sheberhana-\\d{4}-\\d{2}-\\d{2}-before-v${LEGACY + 1}\\.db$`));
  const copy = new DatabaseSync(path.join(backups, names[0]!));
  assert.ok(!columns(copy, "projects").includes("m_flag"));
  copy.close();

  // повторное открытие: миграций нет — копии нет
  fs.rmSync(backups, { recursive: true });
  openDb(file, { backupDir: backups, migrationFiles: loadFileMigrations(mdir) }).close();
  assert.equal(fs.existsSync(backups), false);
});

test("новый файл миграции не требует правки других файлов и тестов: папка с ним применяется целиком", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-new-");
  for (const f of fs.readdirSync(MIGRATIONS_DIR)) {
    if (MIGRATION_FILE_RE.test(f)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  }
  writeMigration(dir, "99991231-spr-999-probe", "CREATE TABLE test_only_mfiles_probe_9999 (id INTEGER PRIMARY KEY);");
  const files = loadFileMigrations(dir);
  assert.deepEqual(
    files.map((f) => f.name),
    [...FILE_MIGRATIONS.map((f) => f.name), "99991231-spr-999-probe"],
  );
  const db = openDb(":memory:", { migrationFiles: files });
  assert.deepEqual(appliedFileMigrations(db), files.map((f) => f.name).sort());
  assert.equal(schemaVersion(db), LEGACY + files.length);
  // результат migrate в номерах старых миграций — проверки остальных тестов от новых файлов не зависят
  assert.deepEqual(migrate(db, MIGRATIONS, files), { from: LEGACY, to: LEGACY });
  db.close();
});

test("настоящая папка миграций: имена по шаблону, свежая база получает все, номер схемы последний", () => {
  for (const f of fs.readdirSync(MIGRATIONS_DIR)) {
    assert.ok(f === "README.md" || MIGRATION_FILE_RE.test(f), `лишний файл в db/migrations: ${f}`);
  }
  const db = openDb(":memory:");
  assert.deepEqual(appliedFileMigrations(db), FILE_MIGRATIONS.map((f) => f.name));
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.equal(LATEST_SCHEMA_VERSION, LEGACY + FILE_MIGRATIONS.length);
  db.close();
});

test("две ветки со своими файлами: файл с ранней датой, влитый позже, всё равно применяется", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-merge-");
  writeMigration(dir, "20261205-spr-b", "CREATE TABLE m_b (x);");
  const db = openDb(":memory:", { migrationFiles: loadFileMigrations(dir) });
  writeMigration(dir, "20261201-spr-a", "CREATE TABLE m_a (x);");
  migrate(db, MIGRATIONS, loadFileMigrations(dir));
  assert.deepEqual(appliedFileMigrations(db), ["20261201-spr-a", "20261205-spr-b"]);
  db.close();
});

test("упавшая файловая миграция откатывается и не записывается", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-bad-");
  writeMigration(dir, "20261201-spr-ok", "CREATE TABLE m_ok (x);");
  writeMigration(dir, "20261202-spr-bad", "CREATE TABLE m_bad (x); INSERT INTO nope VALUES (1);");
  assert.throws(() => openDb(":memory:", { migrationFiles: loadFileMigrations(dir) }), /20261202-spr-bad/);
  const db = new DatabaseSync(":memory:");
  assert.throws(() => migrate(db, MIGRATIONS, loadFileMigrations(dir)), /не применилась/);
  assert.deepEqual(appliedFileMigrations(db), ["20261201-spr-ok"]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'm_bad'").get(), undefined);
  db.close();
});

test("в базе файловая миграция, неизвестная программе, — база новее программы", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-newer-");
  writeMigration(dir, "20261201-spr-a", "CREATE TABLE m_a (x);");
  const db = openDb(":memory:", { migrationFiles: loadFileMigrations(dir) });
  assert.throws(() => migrate(db, MIGRATIONS, []), /более новой версией/);
  db.close();
});

test("частичная старая схема — файловые миграции ждут, пока применятся все старые", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-partial-");
  writeMigration(dir, "20261201-spr-a", "ALTER TABLE projects ADD COLUMN m_flag INTEGER;");
  const files = loadFileMigrations(dir);
  const db = new DatabaseSync(":memory:");
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 10), files), { from: 0, to: 10 });
  assert.deepEqual(appliedFileMigrations(db), []);
  assert.equal(schemaVersion(db), 10);
  assert.deepEqual(migrate(db, MIGRATIONS, files), { from: 10, to: LEGACY });
  assert.deepEqual(appliedFileMigrations(db), ["20261201-spr-a"]);
  db.close();
});

test("нет папки — пустой список; файл без sql — понятная ошибка", (t) => {
  const dir = tmp(t, "sheberhana-mfiles-empty-");
  assert.deepEqual(loadFileMigrations(path.join(dir, "nope")), []);
  fs.writeFileSync(path.join(dir, "20261201-spr-x.ts"), "export const other = 1;\n");
  assert.throws(() => loadFileMigrations(dir), /нужен экспорт sql/);
});
