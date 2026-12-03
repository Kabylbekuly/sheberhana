import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ChatMessageSchema, CreateProjectSchema } from "@sheberhana/shared";
import { FILE_MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { getChat, listChatMessages, listChats } from "../src/db/chats.ts";
import { insertProject } from "../src/db/projects.ts";

// Перенос идей в чаты (SPR-65-SERVER-IDEAS_TO_CHATS): миграция 20261209-spr-65-server-ideas_to_chats.

const MIGRATION = "20261209-spr-65-server-ideas_to_chats";
const T0 = "2026-12-03 10:00";

function before(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:", { migrationFiles: FILE_MIGRATIONS.filter((f) => f.name < MIGRATION) });
  const mk = (name: string) => insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}` }), T0).id;
  return { db, pid: mk("demo"), pid2: mk("other") };
}

function orchestra(db: DatabaseSync, pid: number, o: { goal: string; kind?: string; report?: string; created?: string; updated?: string }): number {
  const r = db
    .prepare("INSERT INTO orchestras (project_id, goal, kind, report, created, updated) VALUES (?, ?, ?, ?, ?, ?)")
    .run(pid, o.goal, o.kind ?? "idea", o.report ?? "", o.created ?? "2026-11-20 09:00:00", o.updated ?? "2026-11-21 12:30:00");
  return Number(r.lastInsertRowid);
}

function build(db: DatabaseSync, oid: number, number: number): number {
  const r = db
    .prepare("INSERT INTO orchestra_builds (orchestra_id, number, created, updated) VALUES (?, ?, '2026-11-20 09:00:00', '2026-11-20 09:00:00')")
    .run(oid, number);
  return Number(r.lastInsertRowid);
}

function msg(db: DatabaseSync, bid: number, author: string, kind: string, text: string, created: string): void {
  db.prepare("INSERT INTO orchestra_messages (build_id, author, kind, text, created) VALUES (?, ?, ?, ?, ?)").run(bid, author, kind, text, created);
}

function rows(db: DatabaseSync, chatId: number): { author: string; role_key: string | null; kind: string; text: string; created: string }[] {
  return db
    .prepare("SELECT author, role_key, kind, text, created FROM chat_messages WHERE chat_id = ? ORDER BY id")
    .all(chatId) as never;
}

test("идея становится чатом только для чтения: заголовок, время, источник, проект", () => {
  const { db, pid, pid2 } = before();
  const a = orchestra(db, pid, { goal: `  Как хранить заметки\nвторая строка` });
  const b = orchestra(db, pid2, { goal: "x".repeat(200), created: "2026-11-01 08:00:00", updated: "2026-11-02 08:00:01" });
  migrate(db);
  const chat = listChats(db, pid, { archived: true, source: `idea:${a}` })[0];
  assert.ok(chat);
  assert.equal(chat.title, "Идея: Как хранить заметки");
  assert.equal(chat.read_only, true);
  assert.equal(chat.source, `idea:${a}`);
  assert.equal(chat.created, "2026-11-20 09:00:00");
  assert.equal(chat.updated, "2026-11-21 12:30:00");
  assert.equal(chat.archived, false);
  assert.equal(chat.agent_id, null);
  const other = listChats(db, pid2, { source: `idea:${b}` })[0];
  assert.ok(other);
  assert.equal(other.title, `Идея: ${"x".repeat(80)}`);
  assert.equal(other.created, "2026-11-01 08:00:00");
  assert.equal(getChat(db, pid, other.id), undefined, "чат чужого проекта не виден");
});

test("сообщения идут по сборкам и id, с исходным временем; авторы: владелец, роли, служебные", () => {
  const { db, pid } = before();
  const oid = orchestra(db, pid, { goal: "Идея", report: "Выбрали вариант Б" });
  const b1 = build(db, oid, 1);
  const b2 = build(db, oid, 2);
  // вторая сборка вставлена раньше первой: порядок задаёт номер сборки, не id
  msg(db, b2, "owner", "message", "продолжим", "2026-11-21 10:00:00");
  msg(db, b1, "orchestrator", "system", "Сборка 1", "2026-11-20 09:00:01");
  msg(db, b1, "architect", "message", "предлагаю А", "2026-11-20 09:05:00");
  msg(db, b1, "qa-lead", "question", "а тесты?", "2026-11-20 09:06:00");
  msg(db, b1, "owner", "message", "да", "2026-11-20 09:07:00");
  msg(db, b1, "Weird Key", "message", "странный автор", "2026-11-20 09:08:00");
  migrate(db);
  const chat = listChats(db, pid, { source: `idea:${oid}`, archived: true })[0];
  assert.ok(chat);
  assert.deepEqual(
    rows(db, chat.id).map((r) => [r.author, r.role_key, r.kind, r.text, r.created]),
    [
      ["system", null, "system", "Сборка 1", "2026-11-20 09:00:01"],
      ["role:architect", "architect", "message", "предлагаю А", "2026-11-20 09:05:00"],
      ["role:qa-lead", "qa-lead", "message", "а тесты?", "2026-11-20 09:06:00"],
      ["owner", null, "message", "да", "2026-11-20 09:07:00"],
      ["system", null, "message", "странный автор", "2026-11-20 09:08:00"],
      ["owner", null, "message", "продолжим", "2026-11-21 10:00:00"],
      ["system", null, "system", "Итог идеи\n\nВыбрали вариант Б", "2026-11-21 12:30:00"],
    ],
  );
  const page = listChatMessages(db, chat.id, {});
  assert.equal(page.items.length, 7);
  for (const m of page.items) ChatMessageSchema.parse(m);
});

test("база без идей: чатов не появляется, оркестр kind = build не переносится", () => {
  const { db, pid } = before();
  const oid = orchestra(db, pid, { goal: "Сборка", kind: "build" });
  msg(db, build(db, oid, 1), "owner", "message", "привет", "2026-11-20 09:00:00");
  migrate(db);
  assert.equal(listChats(db, pid, { archived: true }).length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM chat_messages").get() as { n: number }).n, 0);
});

test("идея без сообщений и итога — пустой чат; пустая первая строка цели — запасное название", () => {
  const { db, pid } = before();
  const oid = orchestra(db, pid, { goal: "\n\nпосле пустой строки" });
  migrate(db);
  const chat = listChats(db, pid, { source: `idea:${oid}` })[0];
  assert.ok(chat);
  assert.equal(chat.title, "Идея: без названия");
  assert.equal(rows(db, chat.id).length, 0);
});

test("обычные чаты не затронуты: source и read_only у них пусты", () => {
  const { db, pid } = before();
  db.prepare("INSERT INTO chats (project_id, title, created, updated) VALUES (?, 'Мой', '2026-11-20 09:00:00', '2026-11-20 09:00:00')").run(pid);
  migrate(db);
  const chat = listChats(db, pid, {})[0];
  assert.ok(chat);
  assert.equal("source" in chat, false);
  assert.equal("read_only" in chat, false);
  assert.equal(listChats(db, pid, { source: "idea:1", archived: true }).length, 0);
});
