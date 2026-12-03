import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { FILE_MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { createChat } from "../src/db/chats.ts";
import {
  createChatMcpKey,
  createMcpKey,
  createMcpRequest,
  decideMcpRequest,
  deleteMcpKey,
  findMcpKey,
  findMcpKeyBinding,
  getMcpKey,
  getMcpKeyBinding,
  getMcpRequest,
  listChatRequests,
  listMcpKeys,
  mcpRequestChat,
  revokeMcpKey,
  updateMcpKey,
} from "../src/db/mcp-keys.ts";
import { mcpKeyHash } from "../src/token.ts";

const NAME = "20261130-spr-37-server-mcp_permissions";

test("миграция mcp_permissions: база без неё обновляется, старые проекты целы, таблицы пусты", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  // база до этой миграции: без неё и без более поздних (SPR-59 дописывает колонки в mcp_keys)
  const before = FILE_MIGRATIONS.filter((m) => m.name < NAME);
  migrate(db, undefined, before);
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/tmp/old-mcp', '2026-01-01 00:00')").run();
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mcp_keys'").get(), undefined);
  migrate(db);
  assert.deepEqual(listMcpKeys(db), []);
  assert.equal((db.prepare("SELECT name FROM projects").get() as { name: string }).name, "old");
  // повторный migrate ничего не ломает
  migrate(db);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE name = ?").get(NAME) as { n: number }).n, 1);
});

test("ключи: CHECK уровня и режима, хеш уникален, правка частичная", () => {
  const db = openDb(":memory:");
  const k = createMcpKey(db, { name: "a", level: "write", mode: "auto" });
  assert.equal(findMcpKey(db, k.key)?.level, "write");
  assert.throws(() =>
    db.prepare("INSERT INTO mcp_keys (name, key_hash, level, mode, created) VALUES ('x', 'h', 'root', 'auto', '')").run(),
  );
  assert.throws(() =>
    db.prepare("INSERT INTO mcp_keys (name, key_hash, level, mode, created) VALUES ('x', ?, 'read', 'auto', '')").run(mcpKeyHash(k.key)),
  );
  assert.deepEqual(updateMcpKey(db, k.id, { mode: "ask" })?.level, "write");
  assert.equal(updateMcpKey(db, 999, { mode: "ask" }), undefined);
});

test("запросы: решение только из pending; удаление ключа оставляет запрос с key_id = null", () => {
  const db = openDb(":memory:");
  const k = createMcpKey(db, { name: "a", level: "manage", mode: "ask" });
  const r = createMcpRequest(db, { key: k, tool: "stop_runners", args: { project_id: 3 } });
  assert.equal(r.project_id, 3);
  assert.equal(r.status, "pending");
  assert.equal(decideMcpRequest(db, r.id, "rejected"), true);
  assert.equal(decideMcpRequest(db, r.id, "approved"), false);
  assert.equal(getMcpRequest(db, r.id)?.status, "rejected");
  const r2 = createMcpRequest(db, { key: k, tool: "create_project", args: { name: "x" } });
  assert.equal(r2.project_id, null);
  db.prepare("DELETE FROM mcp_keys WHERE id = ?").run(k.id);
  assert.equal(getMcpRequest(db, r2.id)?.key_id, null);
  assert.equal(getMcpRequest(db, r2.id)?.key_name, "a");
});

test("ключ хода чата: manage + ask, имя «чат №», не в списке, отзыв, привязка; запросы пишут чат ключа", () => {
  const db = openDb(":memory:");
  const pid = Number(db.prepare("INSERT INTO projects (name, path, created) VALUES ('p', '/tmp/p-mcp', '2026-12-03 00:00')").run().lastInsertRowid);
  const chatId = createChat(db, { project_id: pid }).id;
  const otherChat = createChat(db, { project_id: pid }).id;
  const personal = createMcpKey(db, { name: "личный", level: "write", mode: "auto" });
  const k = createChatMcpKey(db, { project_id: pid, chat_id: chatId });
  assert.match(k.key, /^qjk_/);
  assert.equal(k.name, `чат №${chatId}`);
  assert.equal(k.level, "manage");
  assert.equal(k.mode, "ask");
  assert.deepEqual(listMcpKeys(db).map((x) => x.id), [personal.id], "ключи чатов в списке не показываются");
  assert.deepEqual(findMcpKeyBinding(db, k.key)?.chat, { project_id: pid, chat_id: chatId });
  assert.equal(findMcpKeyBinding(db, personal.key)?.chat, null);
  // ключ чата через правку и удаление личных ключей не меняется
  assert.equal(updateMcpKey(db, k.id, { mode: "auto" }), undefined);
  assert.equal(deleteMcpKey(db, k.id), false);
  assert.equal(getMcpKey(db, k.id)?.mode, "ask");

  const bound = { project_id: pid, chat_id: chatId };
  const r1 = createMcpRequest(db, { key: k, tool: "mark_ready", args: { project_id: pid }, chat: bound });
  const r2 = createMcpRequest(db, { key: k, tool: "start_task", args: { project_id: pid }, chat: bound });
  const rp = createMcpRequest(db, { key: personal, tool: "start_task", args: { project_id: pid } });
  const chatOf = (id: number) => (db.prepare("SELECT chat_id FROM mcp_requests WHERE id = ?").get(id) as { chat_id: number | null }).chat_id;
  assert.equal(chatOf(r1.id), chatId);
  assert.equal(chatOf(rp.id), null);
  // переданный chat — только признак: chat_id берётся из ключа, подменить его нельзя
  const foreign = { project_id: pid, chat_id: otherChat };
  const rx = createMcpRequest(db, { key: k, tool: "start_task", args: { project_id: pid }, chat: foreign });
  const rpx = createMcpRequest(db, { key: personal, tool: "start_task", args: { project_id: pid }, chat: foreign });
  assert.equal(chatOf(rx.id), chatId, "ключ чата — свой чат, а не переданный");
  assert.equal(chatOf(rpx.id), null, "личный ключ — без чата даже с переданным chat");
  db.prepare("DELETE FROM mcp_requests WHERE id IN (?, ?)").run(rx.id, rpx.id);
  assert.deepEqual(listChatRequests(db, chatId, k.id).map((r) => r.id), [r1.id, r2.id]);
  assert.deepEqual(listChatRequests(db, otherChat, k.id), [], "ключ другого чата — пусто");
  assert.deepEqual(listChatRequests(db, chatId, personal.id), []);
  assert.deepEqual(mcpRequestChat(db, r2.id), bound);
  assert.equal(mcpRequestChat(db, rp.id), null);

  assert.equal(revokeMcpKey(db, k.id), true);
  assert.equal(revokeMcpKey(db, k.id), false);
  assert.equal(findMcpKey(db, k.key), undefined, "отозванный не находится");
  assert.equal(findMcpKeyBinding(db, k.key), undefined);
  assert.deepEqual(getMcpKeyBinding(db, k.id)?.chat, bound, "по id — и после отзыва");
  assert.deepEqual(listChatRequests(db, chatId, k.id).map((r) => r.id), [r1.id, r2.id], "запросы остаются");
  assert.equal(findMcpKey(db, personal.key)?.id, personal.id);
  // удаление личного ключа работает как раньше
  assert.equal(deleteMcpKey(db, personal.id), true);
});
