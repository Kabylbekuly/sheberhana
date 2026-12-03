import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import { FILE_MIGRATIONS, openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";

const MIGRATION = "20261205-spr-58-server-chat_schema";
const T0 = "2026-12-03 10:00";
const S0 = "2026-12-03 10:00:00";

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function addChat(db: DatabaseSync, pid: number, title = "Новый чат", agentId: number | null = null): number {
  const r = db
    .prepare("INSERT INTO chats (project_id, title, agent_id, created, updated) VALUES (?, ?, ?, ?, ?)")
    .run(pid, title, agentId, S0, S0);
  return Number(r.lastInsertRowid);
}

function addMessage(db: DatabaseSync, chatId: number, kind = "message", runId: number | null = null): number {
  const r = db
    .prepare("INSERT INTO chat_messages (chat_id, author, role_key, model, kind, text, run_id, created) VALUES (?, 'owner', NULL, NULL, ?, 'привет', ?, ?)")
    .run(chatId, kind, runId, S0);
  return Number(r.lastInsertRowid);
}

function addRun(db: DatabaseSync, pid: number): number {
  const r = db
    .prepare("INSERT INTO runs (project_id, agent, role, engine, started) VALUES (?, 'chat', 'worker', 'claude', ?)")
    .run(pid, S0);
  return Number(r.lastInsertRowid);
}

function count(db: DatabaseSync, table: string, where = "1"): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

test("миграция чата есть в списке файлов и создаёт три таблицы с индексами", () => {
  assert.ok(FILE_MIGRATIONS.some((m) => m.name === MIGRATION), "миграция не найдена");
  const { db } = setup();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('chats','chat_messages','project_chat_settings') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(tables, ["chat_messages", "chats", "project_chat_settings"]);
  const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('chats_project','chat_messages_chat') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(idx, ["chat_messages_chat", "chats_project"]);
  const cols = (db.prepare("SELECT name FROM pragma_index_info('chats_project')").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(cols, ["project_id", "archived_at", "updated"]);
});

test("вставка и чтение: чат с умолчаниями, сообщение, настройки проекта", () => {
  const { db, pid } = setup();
  const agent = insertAgent(db, { name: "main", role: "worker", engine: "claude", allowed_commands: [] });
  const cid = addChat(db, pid, "План", agent.id);
  const chat = db.prepare("SELECT * FROM chats WHERE id = ?").get(cid) as Record<string, unknown>;
  assert.equal(chat.title, "План");
  assert.equal(chat.agent_id, agent.id);
  assert.equal(chat.answered_id, 0);
  assert.equal(chat.archived_at, null);
  assert.equal(chat.engine_session_id, null);
  assert.equal(chat.session_engine, null);

  const mid = addMessage(db, cid);
  const msg = db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(mid) as Record<string, unknown>;
  assert.equal(msg.chat_id, cid);
  assert.equal(msg.author, "owner");
  assert.equal(msg.kind, "message");
  assert.equal(msg.run_id, null);

  db.prepare("INSERT INTO project_chat_settings (project_id, agent_id) VALUES (?, ?)").run(pid, agent.id);
  assert.equal((db.prepare("SELECT agent_id FROM project_chat_settings WHERE project_id = ?").get(pid) as { agent_id: number }).agent_id, agent.id);
  // одна строка на проект
  assert.throws(() => db.prepare("INSERT INTO project_chat_settings (project_id, agent_id) VALUES (?, NULL)").run(pid), /UNIQUE|PRIMARY/);
});

test("удаление проекта удаляет его чаты, сообщения и настройки, чужие остаются", () => {
  const { db, pid, pid2 } = setup();
  const c1 = addChat(db, pid);
  addMessage(db, c1);
  addMessage(db, c1, "system");
  const c2 = addChat(db, pid2);
  addMessage(db, c2);
  db.prepare("INSERT INTO project_chat_settings (project_id, agent_id) VALUES (?, NULL)").run(pid);

  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(count(db, "chats", `project_id = ${pid}`), 0);
  assert.equal(count(db, "chat_messages", `chat_id = ${c1}`), 0);
  assert.equal(count(db, "project_chat_settings"), 0);
  assert.equal(count(db, "chats"), 1);
  assert.equal(count(db, "chat_messages", `chat_id = ${c2}`), 1);
});

test("удаление чата удаляет его сообщения", () => {
  const { db, pid } = setup();
  const c1 = addChat(db, pid);
  const c2 = addChat(db, pid);
  addMessage(db, c1);
  addMessage(db, c2);
  db.prepare("DELETE FROM chats WHERE id = ?").run(c1);
  assert.equal(count(db, "chat_messages"), 1);
  assert.equal(count(db, "chat_messages", `chat_id = ${c2}`), 1);
});

test("удаление запуска обнуляет run_id сообщения, само сообщение остаётся", () => {
  const { db, pid } = setup();
  const cid = addChat(db, pid);
  const run = addRun(db, pid);
  const mid = addMessage(db, cid, "message", run);
  db.prepare("DELETE FROM runs WHERE id = ?").run(run);
  const row = db.prepare("SELECT run_id, text FROM chat_messages WHERE id = ?").get(mid) as { run_id: number | null; text: string };
  assert.equal(row.run_id, null);
  assert.equal(row.text, "привет");
});

test("удаление агента обнуляет agent_id в чате и в настройках проекта", () => {
  const { db, pid } = setup();
  const agent = insertAgent(db, { name: "main", role: "worker", engine: "claude", allowed_commands: [] });
  const cid = addChat(db, pid, "x", agent.id);
  db.prepare("INSERT INTO project_chat_settings (project_id, agent_id) VALUES (?, ?)").run(pid, agent.id);
  db.prepare("DELETE FROM agents WHERE id = ?").run(agent.id);
  assert.equal((db.prepare("SELECT agent_id FROM chats WHERE id = ?").get(cid) as { agent_id: number | null }).agent_id, null);
  assert.equal(count(db, "project_chat_settings", `project_id = ${pid} AND agent_id IS NULL`), 1);
});

test("вид и автор не проверяются базой: critique и любой автор принимаются", () => {
  const { db, pid } = setup();
  const cid = addChat(db, pid);
  const mid = addMessage(db, cid, "critique");
  assert.equal((db.prepare("SELECT kind FROM chat_messages WHERE id = ?").get(mid) as { kind: string }).kind, "critique");
  db.prepare("INSERT INTO chat_messages (chat_id, author, kind, text, created) VALUES (?, 'agent:7', 'card', '', ?)").run(cid, S0);
  assert.equal(count(db, "chat_messages", `chat_id = ${cid}`), 2);
});

test("сообщение в несуществующий чат база отвергает", () => {
  const { db } = setup();
  assert.throws(() => addMessage(db, 999), /FOREIGN KEY/);
});
