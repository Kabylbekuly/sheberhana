import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { DatabaseSync } from "node:sqlite";
import { BackupStatusSchema } from "@sheberhana/shared";
import { registerBackup } from "../src/api/backup.ts";
import { dailyBackup, lastLocalBackup, lastLocalBackupOk, verifyBackup } from "../src/db/backup.ts";
import { openDb } from "../src/db/index.ts";
import { setSetting } from "../src/db/settings.ts";
import { listAttention } from "../src/overview/attention.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-bverify-"));
}

test("годная копия проходит проверку и записывается в состояние", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const dir = path.join(home, "backups");
  const file = dailyBackup(db, dir, new Date(2026, 11, 3, 10));
  assert.ok(file);
  assert.equal(verifyBackup(file, db), null);
  const last = lastLocalBackup(db)!;
  assert.equal(last.ok, true);
  assert.equal(last.verified, true);
  assert.equal(last.file, "sheberhana-2026-12-03.db");
  assert.equal(last.size, fs.statSync(file).size);
  assert.ok(last.size > 0);
  assert.deepEqual(lastLocalBackupOk(db), last);
  db.close();
});

test("обрезанный файл не проходит проверку", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const file = path.join(home, "cut.db");
  const good = path.join(home, "good.db");
  db.exec(`VACUUM INTO '${good}'`);
  const buf = fs.readFileSync(good);
  fs.writeFileSync(file, buf.subarray(0, Math.floor(buf.length / 3)));
  assert.notEqual(verifyBackup(file, db), null);
  fs.writeFileSync(file, "это не база данных, совсем");
  assert.notEqual(verifyBackup(file, db), null);
  db.close();
});

test("копия с другим числом миграций не проходит", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const file = path.join(home, "copy.db");
  db.exec(`VACUUM INTO '${file}'`);
  assert.equal(verifyBackup(file, db), null);
  db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES ('x.sql', 'now')").run();
  assert.match(verifyBackup(file, db)!, /миграций/);
  db.close();
});

test("копия без таблицы runs не проходит", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const file = path.join(home, "copy.db");
  db.exec(`VACUUM INTO '${file}'`);
  const c = new DatabaseSync(file);
  c.exec("DROP TABLE runs");
  c.close();
  assert.match(verifyBackup(file, db)!, /runs/);
  db.close();
});

test("порченая суточная копия становится *.bad, не годна и не считается в семь суточных", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const dir = path.join(home, "backups");
  fs.mkdirSync(dir);
  for (let d = 1; d <= 7; d++) fs.writeFileSync(path.join(dir, `sheberhana-2026-11-0${d}.db`), "x");
  // подменяем копию на порченую сразу после VACUUM: проверяем реальную ветку dailyBackup, а не отдельный вызов
  const origExec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    origExec(sql);
    const m = /VACUUM INTO '(.+)'/.exec(sql);
    if (m) fs.writeFileSync(m[1]!, fs.readFileSync(m[1]!).subarray(0, 100));
  }) as typeof db.exec;
  assert.throws(() => dailyBackup(db, dir, new Date(2026, 11, 3, 10)), /не прошла проверку/);
  db.exec = origExec;

  const names = fs.readdirSync(dir).sort();
  assert.ok(names.includes("sheberhana-2026-12-03.db.bad"));
  assert.ok(!names.includes("sheberhana-2026-12-03.db"));
  assert.equal(names.filter((n) => /^sheberhana-\d{4}-\d{2}-\d{2}\.db$/.test(n)).length, 7, "старые суточные не удалены");
  const last = lastLocalBackup(db)!;
  assert.equal(last.ok, false);
  assert.equal(last.verified, false);
  assert.equal(last.file, "sheberhana-2026-12-03.db.bad");
  assert.ok(last.error.length > 0);
  assert.equal(lastLocalBackupOk(db), null);

  // следующий час: копия за день делается заново и годная
  assert.ok(dailyBackup(db, dir, new Date(2026, 11, 3, 11)));
  assert.equal(lastLocalBackup(db)!.ok, true);
  db.close();
});

test("сбой самого копирования записывается в состояние", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const blocked = path.join(home, "file");
  fs.writeFileSync(blocked, "x");
  assert.throws(() => dailyBackup(db, blocked, new Date(2026, 11, 3, 10)));
  const last = lastLocalBackup(db)!;
  assert.equal(last.ok, false);
  assert.ok(last.error.length > 0);
  db.close();
});

test("GET /api/backup отдаёт состояние последней копии и проверки", async (t) => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const dir = path.join(home, "backups");
  const app = Fastify();
  registerBackup(app, { db, paths: { localDir: dir, keyFile: path.join(home, "backup-key"), gitDir: path.join(home, "git") } });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const empty = BackupStatusSchema.parse((await app.inject("/api/backup")).json());
  assert.equal(empty.local_last, null);
  assert.equal(empty.local_last_ok, null);

  dailyBackup(db, dir, new Date(2026, 11, 3, 10));
  const res = BackupStatusSchema.parse((await app.inject("/api/backup")).json());
  assert.equal(res.local_last?.verified, true);
  assert.equal(res.local_last?.file, "sheberhana-2026-12-03.db");
  assert.ok((res.local_last?.size ?? 0) > 0);
  assert.equal(res.local_last_ok?.error, "");
});

function setLocal(db: DatabaseSync, key: string, s: object): void {
  setSetting(db, key, JSON.stringify(s));
}

test("«Ждёт меня»: сбой копии и копия старше 36 часов появляются и исчезают", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  const now = new Date(2026, 11, 3, 12, 0, 0);
  const copyItems = () => listAttention(db, { runners: [], now }).items.filter((i) => i.who === "backup" || i.who === "backup-offsite");

  assert.deepEqual(copyItems(), [], "записей о копиях нет — пункта нет");

  const ok = { time: "2026-12-03 03:00:00", ok: true, file: "sheberhana-2026-12-03.db", size: 10, verified: true, error: "" };
  setLocal(db, "backup_local_last", ok);
  setLocal(db, "backup_local_last_ok", ok);
  assert.deepEqual(copyItems(), [], "свежая годная копия");

  // 36 часов ровно — ещё не старая; 36 часов и секунда — старая
  const edge = { ...ok, time: "2026-12-02 00:00:00" };
  setLocal(db, "backup_local_last", edge);
  setLocal(db, "backup_local_last_ok", edge);
  assert.deepEqual(copyItems(), []);
  const stale = { ...ok, time: "2026-12-01 23:59:59" };
  setLocal(db, "backup_local_last", stale);
  setLocal(db, "backup_local_last_ok", stale);
  let items = copyItems();
  assert.equal(items.length, 1);
  assert.match(items[0]!.text, /^Копия базы не сделана или не прошла проверку: .*36 часов/);
  assert.equal(items[0]!.project_id, 0);
  assert.equal(items[0]!.kind, "backup_failed");

  // сбой последней попытки — причина в тексте
  setLocal(db, "backup_local_last", { ...ok, ok: false, verified: false, file: "sheberhana-2026-12-03.db.bad", error: "integrity_check: page 5 broken" });
  setLocal(db, "backup_local_last_ok", ok);
  items = copyItems();
  assert.equal(items.length, 1);
  assert.match(items[0]!.text, /integrity_check: page 5 broken/);
  assert.equal(items[0]!.kind, "backup_failed");
  assert.equal(items[0]!.who, "backup");

  // удачная копия — пункт исчезает
  setLocal(db, "backup_local_last", ok);
  assert.deepEqual(copyItems(), []);

  // сбой отправки наружу — свой пункт; удачная — исчезает
  setLocal(db, "backup_offsite_last", { time: "2026-12-03 04:00:00", ok: false, kind: "folder", file: "", message: "папка недоступна" });
  items = copyItems();
  assert.equal(items.length, 1);
  assert.equal(items[0]!.who, "backup-offsite");
  assert.equal(items[0]!.kind, "backup_failed");
  assert.match(items[0]!.text, /папка недоступна/);
  setLocal(db, "backup_offsite_last", { time: "2026-12-03 05:00:00", ok: true, kind: "folder", file: "f", message: "ок" });
  assert.deepEqual(copyItems(), []);

  // испорченная запись не роняет список
  setSetting(db, "backup_local_last", "{не json");
  assert.deepEqual(copyItems(), []);

  // в списке по проекту копий нет
  setLocal(db, "backup_local_last", { ...ok, ok: false, verified: false, error: "e" });
  assert.equal(listAttention(db, { runners: [], now, project: 1 }).items.filter((i) => i.who === "backup").length, 0);
  db.close();
});

test("«Ждёт меня»: пункты о копиях не добавляют запросов", () => {
  const home = tmp();
  const db = openDb(path.join(home, "sheberhana.db"));
  let n = 0;
  const orig = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    n++;
    return orig(sql);
  }) as typeof db.prepare;
  listAttention(db, { runners: [] });
  const without = n;
  setLocal(db, "backup_local_last", { time: "2026-12-03 03:00:00", ok: false, file: "", size: 0, verified: false, error: "e" });
  setLocal(db, "backup_offsite_last", { time: "2026-12-03 04:00:00", ok: false, kind: "git", file: "", message: "m" });
  n = 0;
  const items = listAttention(db, { runners: [] }).items.filter((i) => i.who?.startsWith("backup"));
  assert.equal(items.length, 2);
  assert.equal(n, without, "пункты о копиях идут общим запросом, число выборок не растёт");
  db.prepare = orig;
  db.close();
});
