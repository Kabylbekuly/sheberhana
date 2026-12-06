import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  FILE_MIGRATIONS,
  LATEST_SCHEMA_VERSION,
  forgetMemorySnapshot,
  hasMemorySnapshot,
  openDb,
  schemaVersion,
} from "../src/db/index.ts";

// Снимок свежей базы в памяти: повторное openDb(":memory:") загружает копию вместо 80+ миграций.

/** Схема целиком: таблицы, индексы, триггеры, представления — как их видит sqlite_master. */
function schemaOf(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY type, name")
    .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  return rows.map((r) => `${r.type}|${r.name}|${r.tbl_name}|${r.sql ?? ""}`);
}

/** Данные всех таблиц, кроме времени применения миграций (оно у снимка — время первого открытия). */
function dataOf(db: DatabaseSync): Record<string, unknown[]> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  const out: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
    out[name] = rows.map((r) => {
      const { applied_at: _skip, ...rest } = r;
      return name === "schema_migrations" ? rest : r;
    });
  }
  return out;
}

const pragma = (db: DatabaseSync, name: string) => (db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[name];

/** Свежая база, проигранная миграциями: свой массив файлов (не FILE_MIGRATIONS) снимок не берёт. */
const freshDb = () => openDb(":memory:", { migrationFiles: [...FILE_MIGRATIONS] });

/** serialize/deserialize у node:sqlite — с Node 24.16; на старом Node openDb идёт миграциями, снимка нет. */
const NO_SNAPSHOT = (() => {
  const d = new DatabaseSync(":memory:") as unknown as { serialize?: unknown; close(): void };
  const has = typeof d.serialize === "function";
  d.close();
  return has ? false : "node:sqlite без serialize/deserialize (нужен Node 24.16+)";
})();

test("первое открытие делает снимок, повторное берёт копию с той же схемой и данными", { skip: NO_SNAPSHOT }, (t) => {
  forgetMemorySnapshot();
  assert.equal(hasMemorySnapshot(), false);
  const first = openDb(":memory:");
  t.after(() => first.close());
  assert.equal(hasMemorySnapshot(), true, "после первого открытия снимок готов");

  const copy = openDb(":memory:");
  t.after(() => copy.close());
  const fresh = freshDb();
  t.after(() => fresh.close());

  assert.deepEqual(schemaOf(copy), schemaOf(fresh), "схема копии совпадает со свежей");
  assert.ok(schemaOf(copy).length > 50, "схема не пустая");
  assert.deepEqual(dataOf(copy), dataOf(fresh), "данные миграций (сиды, schema_migrations) те же");
  assert.equal(pragma(copy, "user_version"), pragma(fresh, "user_version"));
  assert.equal(schemaVersion(copy), LATEST_SCHEMA_VERSION);
  assert.equal(pragma(copy, "foreign_keys"), 1, "внешние ключи включены и в копии");
});

test("копии независимы: запись в одну не видна другой и не попадает в снимок", (t) => {
  const a = openDb(":memory:");
  t.after(() => a.close());
  const addProject = (db: DatabaseSync, name: string) =>
    db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, '2026-01-01 00:00:00')").run(name, `/tmp/snap-${name}`);
  addProject(a, "p");
  const b = openDb(":memory:");
  t.after(() => b.close());
  const count = (db: DatabaseSync) => (db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n;
  assert.equal(count(a), 1);
  assert.equal(count(b), 0, "новая копия — из снимка до записи");
  addProject(b, "q");
  assert.equal(count(a), 1, "запись во вторую не видна первой");
});

test("внешние ключи в копии действительно проверяются", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.throws(
    () => db.prepare("INSERT INTO runs (project_id, agent, role, engine, started) VALUES (999, 'a', 'worker', 'fake', '2026-01-01')").run(),
    /FOREIGN KEY constraint failed/,
  );
});

test("свои файловые миграции и база в файле идут прежним путём, снимок не трогают", (t) => {
  forgetMemorySnapshot();
  const custom = openDb(":memory:", { migrationFiles: FILE_MIGRATIONS.slice(0, 1) });
  t.after(() => custom.close());
  assert.equal(hasMemorySnapshot(), false, "база со своим набором миграций не становится снимком");
  assert.deepEqual(
    (custom.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name),
    FILE_MIGRATIONS.slice(0, 1).map((f) => f.name),
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-snap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = openDb(path.join(dir, "x.db"));
  t.after(() => file.close());
  assert.equal(hasMemorySnapshot(), false, "база в файле не становится снимком");
  assert.equal(pragma(file, "journal_mode"), "wal");
});

test("повторное открытие в разы быстрее первого", { skip: NO_SNAPSHOT }, (t) => {
  const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
  const time = (open: () => DatabaseSync) => {
    const t0 = performance.now();
    open().close();
    return performance.now() - t0;
  };
  const fresh = [1, 2, 3, 4, 5].map(() => time(freshDb));
  openDb(":memory:").close();
  const copy = Array.from({ length: 15 }, () => time(() => openDb(":memory:")));
  t.diagnostic(`openDb(":memory:"): миграции ${median(fresh).toFixed(1)} мс, копия снимка ${median(copy).toFixed(2)} мс`);
  assert.ok(median(copy) * 3 < median(fresh), `копия ${median(copy)} мс не в разы быстрее миграций ${median(fresh)} мс`);
});
