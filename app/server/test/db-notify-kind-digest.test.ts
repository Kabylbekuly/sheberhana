import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { FILE_MIGRATIONS, migrate } from "../src/db/index.ts";
import { insertNotification, listNotifications } from "../src/db/notifications.ts";

// SPR-50: вид уведомления room_digest — миграция пересобирает notifications с расширенным CHECK.
const DIGEST_KIND = "20261204-spr-50-server-digest_notify_kind";
const NOW = "2026-12-01 09:00:00";

function before(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS, FILE_MIGRATIONS.filter((f) => f.name < DIGEST_KIND));
  return db;
}

function addProject(db: DatabaseSync, p: string): number {
  return Number(db.prepare("INSERT INTO projects (name, path, created) VALUES ('p', ?, ?)").run(p, NOW).lastInsertRowid);
}

const insertRaw = (db: DatabaseSync, kind: string, pid: number) =>
  db
    .prepare("INSERT INTO notifications (kind, project_id, task_id, title, text, url, time, read, channels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(kind, pid, null, "t", "x", "/u", NOW, 0, "[]");

test("миграция room_digest (SPR-50): до неё вид не вставляется, после — вставляется; старые записи и индексы на месте", () => {
  assert.ok(FILE_MIGRATIONS.some((f) => f.name === DIGEST_KIND), "файл миграции подхватывается");
  const db = before();
  const pid = addProject(db, "/a");
  const other = addProject(db, "/b");
  assert.throws(() => insertRaw(db, "room_digest", pid), /CHECK constraint failed/);

  db.prepare(
    "INSERT INTO notifications (id, kind, project_id, task_id, title, text, url, time, read, channels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(7, "ready_to_accept", pid, "SPR-1-SERVER-X", "Сводка чата: утро · p", "текст", "/p/1/room", "2026-11-30 09:00:00", 1, '["app","telegram"]');
  db.prepare(
    "INSERT INTO notifications (id, kind, project_id, task_id, title, text, url, time, read, channels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(9, "orchestra_waiting", other, null, "Оркестр", "ждёт", "/p/2/orchestras/1", "2026-11-30 10:00:00", 0, "[]");

  migrate(db);

  const rows = db.prepare("SELECT id, kind, project_id, task_id, title, text, url, time, read, channels FROM notifications ORDER BY id").all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      {
        id: 7,
        kind: "ready_to_accept",
        project_id: pid,
        task_id: "SPR-1-SERVER-X",
        title: "Сводка чата: утро · p",
        text: "текст",
        url: "/p/1/room",
        time: "2026-11-30 09:00:00",
        read: 1,
        channels: '["app","telegram"]',
      },
      { id: 9, kind: "orchestra_waiting", project_id: other, task_id: null, title: "Оркестр", text: "ждёт", url: "/p/2/orchestras/1", time: "2026-11-30 10:00:00", read: 0, channels: "[]" },
    ],
  );
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notifications' AND sql IS NOT NULL ORDER BY name").all();
  assert.deepEqual(
    indexes.map((i) => i.name),
    ["notifications_project_id", "notifications_read_id", "notifications_task"],
  );
  assert.ok(!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'notifications_new'").get());

  const n = insertNotification(db, { kind: "room_digest", project_id: pid, title: "Сводка", text: "x", url: "/p/1/room", time: NOW, channels: ["app"] });
  assert.equal(n.kind, "room_digest");
  assert.equal(n.id, 10, "id продолжаются после перенесённых");
  assert.deepEqual(
    listNotifications(db).items.map((x) => x.kind),
    ["room_digest", "orchestra_waiting", "ready_to_accept"],
  );
  // прочие ограничения сохранились: неизвестный вид и read вне 0/1 — отказ, удаление проекта уносит его уведомления
  assert.throws(() => insertRaw(db, "nope", pid), /CHECK constraint failed/);
  assert.throws(
    () => db.prepare("UPDATE notifications SET read = 2 WHERE id = 7").run(),
    /CHECK constraint failed/,
  );
  db.prepare("DELETE FROM projects WHERE id = ?").run(other);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE project_id = ?").get(other)!.c, 0);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);

  // повторный migrate — миграция уже записана, ничего не меняет
  migrate(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM notifications").get()!.c, 2);
  db.close();
});
