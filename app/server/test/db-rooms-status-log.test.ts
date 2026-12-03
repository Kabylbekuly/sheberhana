import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { FILE_MIGRATIONS, MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addSystemMessage, createTopic, ensureProjectRoom, listTopicStatusLog, moveTopic } from "../src/db/rooms.ts";
import { DbError } from "../src/db/tx.ts";

// История статусов тем (SPR-47-SERVER-ROOM_METRICS): таблица topic_status_log, запись в moveTopic и в переходах
// сервиса (системное сообщение «статус: …»), заполнение задним числом из старых системных сообщений.

const MIGRATION = "20261203-spr-47-server-room-metrics";
const NOW = "2026-12-01 10:00:00";

test("миграция заполняет topic_status_log из старых системных сообщений «статус: from → to»", (t) => {
  const db = openDb(":memory:", { migrationFiles: FILE_MIGRATIONS.filter((f) => f.name < MIGRATION) });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'topic_status_log'").get(), undefined);
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  addMember(db, { room_id: room.id, kind: "human", name: "Тимур", role: "tester" });
  const a = createTopic(db, { room_id: room.id, kind: "case", title: "Старое обращение", author: "Тимур", time: NOW });
  const b = createTopic(db, { room_id: room.id, kind: "discussion", title: "Старое обсуждение", author: "owner", time: NOW });
  const msg = (topic: number | null, author: string, role: string | null, kind: string, text: string, time: string) =>
    db
      .prepare("INSERT INTO room_messages (room_id, topic_id, author, author_role, text, kind, created) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(room.id, topic, author, role, text, kind, time);
  msg(a.id, "system", "agent:1", "system", "статус: signal → triage", "2026-12-01 10:05:00");
  msg(a.id, "system", "agent:1", "system", "статус: triage → fixing (задача SPR-1-ALL-BUG1_X)", "2026-12-01 10:10:00");
  msg(a.id, "system", null, "system", "статус: fixing → retest (все задачи влиты)", "2026-12-01 11:00:00");
  msg(a.id, "system", "Тимур", "system", "статус: retest → closed (перепроверка пройдена)", "2026-12-01 11:30:00");
  msg(b.id, "system", "owner", "system", "статус: open → ideas", "2026-12-01 10:20:00");
  // не переходы: обычное сообщение человека, системное без темы, другой текст, кривой статус
  msg(b.id, "Тимур", "tester", "message", "статус: ideas → accepted", "2026-12-01 10:21:00");
  msg(null, "system", null, "system", "статус: open → ideas", "2026-12-01 10:22:00");
  msg(a.id, "system", null, "system", "SPR-1 в hold дольше 30 минут", "2026-12-01 10:40:00");
  msg(b.id, "system", null, "system", "статус: Open → идеи", "2026-12-01 10:41:00");

  migrate(db, MIGRATIONS, FILE_MIGRATIONS);
  const strip = (rows: ReturnType<typeof listTopicStatusLog>) => rows.map((r) => [r.from, r.to, r.at, r.who]);
  assert.deepEqual(strip(listTopicStatusLog(db, a.id)), [
    ["signal", "triage", "2026-12-01 10:05:00", "agent:1"],
    ["triage", "fixing", "2026-12-01 10:10:00", "agent:1"],
    ["fixing", "retest", "2026-12-01 11:00:00", "system"],
    ["retest", "closed", "2026-12-01 11:30:00", "Тимур"],
  ]);
  assert.deepEqual(strip(listTopicStatusLog(db, b.id)), [["open", "ideas", "2026-12-01 10:20:00", "owner"]]);
  // повторный migrate не дублирует
  migrate(db, MIGRATIONS, FILE_MIGRATIONS);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM topic_status_log").get() as { n: number }).n), 5);
});

test("moveTopic пишет переход в историю в той же транзакции; запрещённый переход — ничего", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  const c = createTopic(db, { room_id: room.id, kind: "case", title: "Сигнал", author: "owner", time: NOW });
  moveTopic(db, c.id, "triage", "owner", "2026-12-01 10:01:00", "беру");
  assert.throws(() => moveTopic(db, c.id, "retest", "owner", "2026-12-01 10:02:00"), (e) => e instanceof DbError && e.code === "bad_move");
  // переход сервиса (rooms/case.ts serviceMove) — системным сообщением
  addSystemMessage(db, { room_id: room.id, topic_id: c.id, text: "статус: triage → waiting (проверка)", time: "2026-12-01 10:03:00" });
  addSystemMessage(db, { room_id: room.id, topic_id: c.id, text: "@owner, перепроверьте: статус: x → y", time: "2026-12-01 10:04:00" });
  addSystemMessage(db, { room_id: room.id, topic_id: null, text: "статус: a → b", time: "2026-12-01 10:05:00" });
  assert.deepEqual(
    listTopicStatusLog(db, c.id).map((r) => [r.from, r.to, r.who]),
    [
      ["signal", "triage", "owner"],
      ["triage", "waiting", "system"],
    ],
  );
  // тема удалена — история тоже
  db.prepare("DELETE FROM topics WHERE id = ?").run(c.id);
  assert.deepEqual(listTopicStatusLog(db, c.id), []);
});
