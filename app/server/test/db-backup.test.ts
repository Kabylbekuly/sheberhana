import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backupDb, backupDir, dailyBackup, pruneBackups } from "../src/db/backup.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { start } from "../src/main.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-backup-"));
}

function put(db: DatabaseSync, key: string): void {
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, 'v', 'now')").run(key);
}

test("копия цельная, без -wal/-shm, и содержит записи из WAL", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  put(db, "a");
  put(db, "b");
  const dir = path.join(home, "backups");
  const file = backupDb(db, dir, "sheberhana-2026-11-26.db");
  assert.deepEqual(fs.readdirSync(dir), ["sheberhana-2026-11-26.db"]);
  const copy = new DatabaseSync(file);
  const keys = (copy.prepare("SELECT key FROM settings ORDER BY key").all() as { key: string }[]).map((r) => r.key);
  assert.ok(keys.includes("a") && keys.includes("b"));
  const orig = db.prepare("SELECT count(*) AS n FROM settings").get() as { n: number };
  assert.equal(keys.length, orig.n);
  copy.close();
  db.close();
});

test("dailyBackup: за сегодня уже есть — второй файл не создаётся", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const dir = path.join(home, "backups");
  const now = new Date(2026, 10, 26, 10);
  assert.ok(dailyBackup(db, dir, now));
  assert.equal(dailyBackup(db, dir, new Date(2026, 10, 26, 23)), null);
  assert.deepEqual(fs.readdirSync(dir), ["sheberhana-2026-11-26.db"]);
  db.close();
});

test("восемь суточных — самая старая удаляется; копии перед миграцией чистятся отдельно", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const dir = path.join(home, "backups");
  fs.mkdirSync(dir);
  for (let d = 1; d <= 7; d++) fs.writeFileSync(path.join(dir, `sheberhana-2026-11-0${d}.db`), "x");
  for (let v = 5; v <= 8; v++) fs.writeFileSync(path.join(dir, `sheberhana-2026-11-0${v}-before-v${v}.db`), "x");
  dailyBackup(db, dir, new Date(2026, 10, 8));
  const names = fs.readdirSync(dir).sort();
  assert.ok(!names.includes("sheberhana-2026-11-01.db"));
  assert.equal(names.filter((n) => !n.includes("before")).length, 7);
  assert.deepEqual(
    names.filter((n) => n.includes("before")),
    ["sheberhana-2026-11-06-before-v6.db", "sheberhana-2026-11-07-before-v7.db", "sheberhana-2026-11-08-before-v8.db"],
  );
  db.close();
});

test("pruneBackups не трогает чужие файлы и пропускает отсутствующую папку", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  fs.writeFileSync(path.join(dir, "sheberhana-2026-11-26-before-v9.db"), "x");
  assert.deepEqual(pruneBackups(dir, 1), []);
  assert.deepEqual(pruneBackups(path.join(dir, "нет")), []);
});

test("перед миграцией существующей базы — копия before-vN; новая пустая база без копии", () => {
  const home = tmp();
  const file = path.join(home, "sheberhana.db");
  openDb(file).close();
  assert.equal(fs.existsSync(path.join(home, "backups")), false);

  const file2 = path.join(home, "old.db");
  const old = new DatabaseSync(file2);
  migrate(old, MIGRATIONS.slice(0, MIGRATIONS.length - 1));
  old.close();
  const logs: string[] = [];
  openDb(file2, { log: (m) => logs.push(m) }).close();
  assert.deepEqual(logs, []);
  const names = fs.readdirSync(path.join(home, "backups"));
  assert.equal(names.length, 1);
  assert.match(names[0]!, new RegExp(`^sheberhana-\\d{4}-\\d{2}-\\d{2}-before-v${LATEST_SCHEMA_VERSION}\\.db$`));
});

test("SHEBERHANA_BACKUP_DIR меняет папку копий", () => {
  assert.equal(backupDir("/h", {}), path.join("/h", "backups"));
  assert.equal(backupDir("/h", { SHEBERHANA_BACKUP_DIR: "/elsewhere/b" }), "/elsewhere/b");
});

test("ошибка копирования не падает наружу из старта; при старте копия за сегодня одна", async () => {
  const home = tmp();
  const dest = tmp();
  const prev = process.env.SHEBERHANA_BACKUP_DIR;
  process.env.SHEBERHANA_BACKUP_DIR = dest;
  try {
    for (let i = 0; i < 2; i++) {
      const { app } = await start({ home, port: 0, backup: true });
      await app.close();
    }
    const names = fs.readdirSync(dest);
    assert.equal(names.length, 1);
    assert.match(names[0]!, /^sheberhana-\d{4}-\d{2}-\d{2}\.db$/);

    // папка копий — файл: копирование падает, сервис живёт
    const blocked = path.join(tmp(), "file");
    fs.writeFileSync(blocked, "x");
    process.env.SHEBERHANA_BACKUP_DIR = blocked;
    const { app } = await start({ home: tmp(), port: 0, backup: true });
    await app.close();
  } finally {
    if (prev === undefined) delete process.env.SHEBERHANA_BACKUP_DIR;
    else process.env.SHEBERHANA_BACKUP_DIR = prev;
  }
});
