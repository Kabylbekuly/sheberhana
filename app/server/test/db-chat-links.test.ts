import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ChatLinksViewSchema, CreateProjectSchema } from "@sheberhana/shared";
import type { McpKey, Task } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { FILE_MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { addChatMessage, createChat, listChatMessages } from "../src/db/chats.ts";
import { chatLinksView, chatsForTask, getChatLink, insertChatLink, listChatLinks, updateChatLink } from "../src/db/chat-links.ts";
import { createMcpKey, createMcpRequest, getMcpKey, listMcpKeys, listMcpRequests } from "../src/db/mcp-keys.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import { DbError } from "../src/db/tx.ts";

const MIGRATION = "20261206-spr-59-server-chat_links";
const T0 = "2026-12-03 10:00";
const S0 = "2026-12-03 10:00:00";
const S1 = "2026-12-03 10:05:00";

type T = { after: (fn: () => void) => void };

/** Ключ MCP без самого секрета (как его отдают listMcpKeys/getMcpKey). */
function mkKey(db: DatabaseSync, name: string, level: "write" | "manage" = "write"): McpKey {
  const { key: _secret, ...key } = createMcpKey(db, { name, level, mode: "ask" });
  return key;
}

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: `Задача ${id}`,
    sprint: 59,
    area: "SERVER",
    priority: "P1",
    status: "new",
    branch: `task/${id}`,
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
    ...extra,
  };
}

function setup(t: T) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  const chat = createChat(db, { project_id: pid, time: S0 }).id;
  const chat2 = createChat(db, { project_id: pid, time: S0 }).id;
  const msg = (chatId: number, text = "сделай") => addChatMessage(db, { chat_id: chatId, author: "owner", text, time: S0 }).id;
  // у проекта один идущий план — созданный сразу переводится в ready
  const plan = (projectId = pid) => {
    const id = insertPlan(db, { project_id: projectId, goal: "Большая цель. Вторая фраза", engine: "claude", max_turns: 5, created: S0 }).id;
    db.prepare("UPDATE plans SET status = 'ready' WHERE id = ?").run(id);
    return id;
  };
  return { db, pid, pid2, chat, chat2, msg, plan };
}

test("миграция в списке файлов; старые ключи и запросы MCP читаются без правок, новые колонки NULL", () => {
  assert.ok(FILE_MIGRATIONS.some((m) => m.name === MIGRATION), "миграция не найдена");
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS, FILE_MIGRATIONS.filter((f) => f.name < MIGRATION));
  const pid = Number(db.prepare("INSERT INTO projects (name, path, created) VALUES ('p', '/p', ?)").run(T0).lastInsertRowid);
  const chatId = Number(db.prepare("INSERT INTO chats (project_id, title, created, updated) VALUES (?, 'ч', ?, ?)").run(pid, S0, S0).lastInsertRowid);
  db.prepare("INSERT INTO chat_messages (chat_id, author, kind, text, created) VALUES (?, 'owner', 'message', 'старое', ?)").run(chatId, S0);
  const key = mkKey(db, "старый", "manage");
  const req = createMcpRequest(db, { key, tool: "create_task", args: { project_id: pid } });
  assert.throws(() => db.prepare("SELECT 1 FROM chat_links").get(), /no such table/);

  migrate(db);

  assert.deepEqual(getMcpKey(db, key.id), key);
  assert.deepEqual(listMcpKeys(db), [key]);
  assert.deepEqual(listMcpRequests(db), [req]);
  const raw = db.prepare("SELECT project_id, chat_id, revoked_at FROM mcp_keys").get() as Record<string, unknown>;
  assert.deepEqual({ ...raw }, { project_id: null, chat_id: null, revoked_at: null });
  assert.equal((db.prepare("SELECT chat_id FROM mcp_requests").get() as Record<string, unknown>).chat_id, null);
  const page = listChatMessages(db, chatId);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]!.text, "старое");
  const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'chat_links' AND name LIKE 'chat_links_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(idx, ["chat_links_chat", "chat_links_plan", "chat_links_task"]);
  db.close();
});

test("insertChatLink: статус явно, проект из чата, сообщения только этого чата", (t) => {
  const { db, pid, pid2, chat, chat2, msg, plan } = setup(t);
  insertTask(db, mkTask(pid, "SPR-1-SERVER-A"), "");
  insertTask(db, mkTask(pid2, "SPR-1-SERVER-B"), "");
  const m1 = msg(chat);
  const m2 = msg(chat);
  const foreign = msg(chat2);

  const link = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting", message_ids: [m2, m1, m2], excerpt: "отрывок", request_message_id: m2, time: S0 });
  assert.equal(link.project_id, pid);
  assert.equal(link.status, "drafting");
  assert.deepEqual(link.message_ids, [m2, m1]);
  assert.equal(link.excerpt, "отрывок");
  assert.equal(link.request_message_id, m2);
  assert.equal(link.task_id, null);
  assert.equal(link.error, "");
  assert.deepEqual(getChatLink(db, link.id), link);
  assert.equal(getChatLink(db, link.id, pid2), undefined);
  assert.equal(getChatLink(db, 999), undefined);

  const err = (fn: () => unknown, code: string) => assert.throws(fn, (e: unknown) => e instanceof DbError && e.code === code);
  err(() => insertChatLink(db, { chat_id: chat, kind: "task", status: "linked", message_ids: [foreign] }), "invalid");
  err(() => insertChatLink(db, { chat_id: chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-B" }), "not_found");
  err(() => insertChatLink(db, { chat_id: chat, kind: "plan", status: "planning", plan_id: plan(pid2) }), "not_found");
  err(() => insertChatLink(db, { chat_id: 999, kind: "task", status: "linked" }), "not_found");
  err(() => insertChatLink(db, { chat_id: chat, kind: "critique" as "task", status: "linked" }), "invalid");
  err(() => insertChatLink(db, { chat_id: chat, kind: "task", status: "done" as "linked" }), "invalid");
  err(() => insertChatLink(db, { chat_id: chat, kind: "task", status: "linked", excerpt: "x".repeat(5001) }), "invalid");
  assert.equal(listChatLinks(db, chat).length, 1);

  const upd = updateChatLink(db, link.id, { status: "linked", task_id: "SPR-1-SERVER-A", time: S1 });
  assert.equal(upd?.status, "linked");
  assert.equal(upd?.task_id, "SPR-1-SERVER-A");
  assert.equal(upd?.updated, S1);
  err(() => updateChatLink(db, link.id, { card_message_id: foreign }), "invalid");
  err(() => updateChatLink(db, link.id, { task_id: "SPR-1-SERVER-B" }), "not_found");
  assert.equal(updateChatLink(db, 999, { status: "failed" }), undefined);
  const failed = updateChatLink(db, link.id, { status: "failed", error: "не вышло", time: S1 });
  assert.equal(failed?.error, "не вышло");
  assert.equal(failed?.task_id, "SPR-1-SERVER-A");
});

test("каскады: удаление сообщения, плана, чата и проекта", (t) => {
  const { db, pid, chat, msg, plan } = setup(t);
  const m1 = msg(chat);
  const card = msg(chat, "карточка");
  const planId = plan();
  const link = insertChatLink(db, { chat_id: chat, kind: "plan", status: "planning", request_message_id: m1, plan_id: planId, card_message_id: card });
  db.prepare("DELETE FROM chat_messages WHERE id IN (?, ?)").run(m1, card);
  db.prepare("DELETE FROM plans WHERE id = ?").run(planId);
  const after = getChatLink(db, link.id)!;
  assert.equal(after.request_message_id, null);
  assert.equal(after.card_message_id, null);
  assert.equal(after.plan_id, null);

  const key = mkKey(db, "чат");
  db.prepare("UPDATE mcp_keys SET project_id = ?, chat_id = ? WHERE id = ?").run(pid, chat, key.id);
  const req = createMcpRequest(db, { key, tool: "create_task", args: {} });
  db.prepare("UPDATE mcp_requests SET chat_id = ? WHERE id = ?").run(chat, req.id);
  db.prepare("DELETE FROM chats WHERE id = ?").run(chat);
  assert.equal(getChatLink(db, link.id), undefined);
  assert.equal(getMcpKey(db, key.id), undefined);
  const r = db.prepare("SELECT key_id, chat_id FROM mcp_requests WHERE id = ?").get(req.id) as Record<string, unknown>;
  assert.deepEqual({ ...r }, { key_id: null, chat_id: null });

  const chat3 = createChat(db, { project_id: pid }).id;
  insertChatLink(db, { chat_id: chat3, kind: "task", status: "drafting" });
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM chat_links").get() as { n: number }).n, 0);
});

test("chatsForTask: прямо, через план, через родителя и план родителя; чужой проект и несвязанная — пусто", (t) => {
  const { db, pid, pid2, chat, chat2, plan } = setup(t);
  const planA = plan();
  const planB = plan();
  insertTask(db, mkTask(pid, "SPR-1-SERVER-DIRECT"), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-IN_PLAN", { plan_id: planA }), "");
  insertTask(db, mkTask(pid, "SPR-1-EPIC-PARENT"), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-CHILD", { parent_id: "SPR-1-EPIC-PARENT" }), "");
  insertTask(db, mkTask(pid, "SPR-1-EPIC-PARENT_B", { plan_id: planB }), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-CHILD_B", { parent_id: "SPR-1-EPIC-PARENT_B" }), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-LONELY"), "");
  insertTask(db, mkTask(pid2, "SPR-1-SERVER-DIRECT"), "");

  insertChatLink(db, { chat_id: chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-DIRECT" });
  insertChatLink(db, { chat_id: chat2, kind: "task", status: "linked", task_id: "SPR-1-SERVER-DIRECT" });
  insertChatLink(db, { chat_id: chat2, kind: "task", status: "queued", task_id: "SPR-1-SERVER-DIRECT" });
  insertChatLink(db, { chat_id: chat, kind: "plan", status: "planning", plan_id: planA });
  insertChatLink(db, { chat_id: chat2, kind: "task", status: "linked", task_id: "SPR-1-EPIC-PARENT" });
  insertChatLink(db, { chat_id: chat, kind: "plan", status: "linked", plan_id: planB });

  assert.deepEqual(chatsForTask(db, pid, "SPR-1-SERVER-DIRECT"), [chat, chat2]);
  assert.deepEqual(chatsForTask(db, pid, "SPR-1-SERVER-IN_PLAN"), [chat]);
  assert.deepEqual(chatsForTask(db, pid, "SPR-1-SERVER-CHILD"), [chat2]);
  assert.deepEqual(chatsForTask(db, pid, "SPR-1-SERVER-CHILD_B"), [chat]);
  assert.deepEqual(chatsForTask(db, pid, "SPR-1-SERVER-LONELY"), []);
  assert.deepEqual(chatsForTask(db, pid2, "SPR-1-SERVER-DIRECT"), []);
  assert.deepEqual(chatsForTask(db, pid, "SPR-1-SERVER-NOPE"), []);
});

test("chatLinksView: задача с вопросом, план с задачами, подтверждения; пустой чат", (t) => {
  const { db, pid, pid2, chat, chat2, plan } = setup(t);
  assert.deepEqual(chatLinksView(db, pid, chat), { links: [], confirms: [] });

  const planId = plan();
  db.prepare("UPDATE plans SET title = '' WHERE id = ?").run(planId);
  insertTask(db, mkTask(pid, "SPR-1-SERVER-A", { status: "review", complexity: "hard", merged: "abc123" }), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-P1", { plan_id: planId, status: "hold" }), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-P2", { plan_id: planId }), "");
  db.prepare("INSERT INTO task_questions (project_id, task_id, question, options, details, created) VALUES (?, ?, ?, ?, '', ?)").run(
    pid, "SPR-1-SERVER-P1", "Какой путь?", '["первый","второй"]', S0,
  );
  const l1 = insertChatLink(db, { chat_id: chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-A" });
  const l2 = insertChatLink(db, { chat_id: chat, kind: "plan", status: "planning", plan_id: planId });
  const l3 = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting" });
  insertChatLink(db, { chat_id: chat2, kind: "task", status: "linked", task_id: "SPR-1-SERVER-A" });

  const key = mkKey(db, "чат");
  const idle = mkKey(db, "пустой");
  const global = mkKey(db, "общий", "manage");
  db.prepare("UPDATE mcp_keys SET project_id = ?, chat_id = ? WHERE id IN (?, ?)").run(pid, chat, key.id, idle.id);
  createMcpRequest(db, { key, tool: "create_task", args: { title: "x" } });
  createMcpRequest(db, { key: global, tool: "delete_task", args: {} });
  db.prepare("UPDATE mcp_requests SET status = 'approved', result = 'ok' WHERE key_id = ?").run(key.id);

  const view = chatLinksView(db, pid, chat);
  ChatLinksViewSchema.parse(view);
  assert.deepEqual(view.links.map((l) => l.id), [l1.id, l2.id, l3.id]);
  assert.deepEqual(view.links[0]!.task, { id: "SPR-1-SERVER-A", title: "Задача SPR-1-SERVER-A", status: "review", area: "SERVER", complexity: "hard", merged: "abc123" });
  assert.equal(view.links[0]!.plan, null);
  const p = view.links[1]!.plan!;
  assert.equal(p.title, "Большая цель");
  assert.equal(p.status, "ready");
  assert.deepEqual(p.tasks.map((x) => x.id), ["SPR-1-SERVER-P1", "SPR-1-SERVER-P2"]);
  assert.deepEqual(p.tasks[0]!.question, { question: "Какой путь?", options: ["первый", "второй"] });
  assert.equal(p.tasks[1]!.question, undefined);
  assert.equal(p.tasks[1]!.complexity, null);
  assert.equal(view.links[2]!.task, null);
  assert.deepEqual(view.confirms, [
    { key_id: key.id, requests: [{ id: 1, tool: "create_task", args: { title: "x" }, status: "approved", result: "ok" }] },
    { key_id: idle.id, requests: [] },
  ]);
  // чат чужого проекта — пусто
  assert.deepEqual(chatLinksView(db, pid2, chat), { links: [], confirms: [] });
  // задача удалена — карточка остаётся без задачи
  db.prepare("DELETE FROM tasks WHERE project_id = ? AND id = ?").run(pid, "SPR-1-SERVER-A");
  assert.equal(chatLinksView(db, pid, chat).links[0]!.task, null);
});

test("chatLinksView без N+1: число запросов не растёт с числом связей", (t) => {
  const { db, pid, chat, chat2, plan } = setup(t);
  const fill = (chatId: number, n: number) => {
    for (let i = 0; i < n; i++) {
      const planId = plan();
      const id = `SPR-2-SERVER-C${chatId}_${i}`;
      insertTask(db, mkTask(pid, id), "");
      insertTask(db, mkTask(pid, `${id}_P`, { plan_id: planId }), "");
      insertChatLink(db, { chat_id: chatId, kind: "task", status: "linked", task_id: id });
      insertChatLink(db, { chat_id: chatId, kind: "plan", status: "linked", plan_id: planId });
      const key = mkKey(db, `k${chatId}_${i}`);
      db.prepare("UPDATE mcp_keys SET project_id = ?, chat_id = ? WHERE id = ?").run(pid, chatId, key.id);
      createMcpRequest(db, { key, tool: "create_task", args: {} });
    }
  };
  fill(chat, 1);
  fill(chat2, 6);
  const counted = (chatId: number) => {
    const orig = db.prepare.bind(db);
    let n = 0;
    db.prepare = ((sql: string) => {
      n++;
      return orig(sql);
    }) as typeof db.prepare;
    try {
      const v = chatLinksView(db, pid, chatId);
      return { n, links: v.links.length, confirms: v.confirms.length };
    } finally {
      db.prepare = orig;
    }
  };
  const one = counted(chat);
  const six = counted(chat2);
  assert.equal(one.links, 2);
  assert.equal(six.links, 12);
  assert.equal(six.confirms, 6);
  assert.equal(six.n, one.n);
  assert.ok(one.n <= 5, `запросов ${one.n}`);
});
