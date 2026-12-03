import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CHAT_PAGE_MAX, CreateProjectSchema, ROLE_MODEL_DEFAULT, STARTUP_ROLES } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { addChatMessage, createChat } from "../src/db/chats.ts";
import {
  addChatRole,
  chatMessagesAfter,
  getChatRole,
  getChatRoleSession,
  getRoleModel,
  listChatRoles,
  listRoleModels,
  markRoleSeen,
  removeChatRole,
  setChatRoleModel,
  setChatRoleSession,
  setRoleModel,
} from "../src/db/chat-roles.ts";
import { insertProject } from "../src/db/projects.ts";
import { deleteRole, getRoleByKey, insertRole } from "../src/db/roles.ts";
import { DbError } from "../src/db/tx.ts";

// Роли чата (SPR-60-SERVER-CHAT_ROLES_STORE): миграция role_models/chat_roles и слой db/chat-roles.ts.

const T0 = "2026-12-07 10:00:00";
const T1 = "2026-12-07 10:01:00";

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-07 10:00").id;
  const agent = insertAgent(db, { name: "lead", role: "lead", engine: "claude", model: "claude-opus-5-5", allowed_commands: [] });
  const mkChat = () => createChat(db, { project_id: pid, agent_id: agent.id, time: T0 }).id;
  return { db, pid, mkChat };
}

const isDbError = (code: string) => (err: unknown) => err instanceof DbError && err.code === code;
const count = (db: DatabaseSync, sql: string, ...p: (string | number)[]) =>
  Number((db.prepare(sql).get(...p) as { n: number }).n);

test("миграция: role_models — строка на каждую роль, начальные модели по таблице, engine claude", (t) => {
  const { db } = setup(t);
  const rows = db.prepare("SELECT role_key, engine, model, updated FROM role_models").all() as {
    role_key: string;
    engine: string;
    model: string;
    updated: string;
  }[];
  assert.equal(rows.length, STARTUP_ROLES.length);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM roles WHERE key NOT IN (SELECT role_key FROM role_models)"), 0);
  const by = new Map(rows.map((r) => [r.role_key, r.model]));
  for (const k of ["architect", "cto", "security", "qa-lead"]) assert.equal(by.get(k), "claude-opus-5-5", k);
  for (const k of ["growth", "designer", "product"]) assert.equal(by.get(k), "claude-fable-5-2", k);
  for (const k of ["backend", "support", "ceo", "qa", "frontend"]) assert.equal(by.get(k), "claude-sonnet-5-5", k);
  for (const r of rows) {
    assert.equal(r.engine, "claude");
    assert.match(r.updated, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  }
  // каждая начальная модель есть в каталоге как модель Claude
  for (const m of new Set(by.values())) {
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM models WHERE engine = 'claude' AND model_id = ?", m), 1, m);
  }
});

test("listRoleModels и getRoleModel: порядок справочника, короткое имя; роль без строки — модель по умолчанию", (t) => {
  const { db } = setup(t);
  const list = listRoleModels(db);
  assert.deepEqual(list.map((r) => r.role_key), STARTUP_ROLES.map((r) => r.key));
  const arch = list.find((r) => r.role_key === "architect")!;
  assert.equal(arch.model_name, "Opus");
  assert.equal(arch.title, "Архитектор");
  assert.equal(list.find((r) => r.role_key === "growth")!.model_name, "Fable");
  insertRole(db, { key: "lawyer", title: "Юрист", rights: "worker", summary: "", instruction: "" });
  assert.deepEqual(getRoleModel(db, "lawyer"), { engine: "claude", model: ROLE_MODEL_DEFAULT });
  const law = listRoleModels(db).find((r) => r.role_key === "lawyer")!;
  assert.equal(law.model, ROLE_MODEL_DEFAULT);
  assert.equal(law.model_name, "Sonnet");
  assert.deepEqual(getRoleModel(db, "nobody"), { engine: "claude", model: ROLE_MODEL_DEFAULT });
});

test("setRoleModel: модель Claude из каталога; чужой движок, неизвестная модель и нет роли — ошибка без записи", (t) => {
  const { db } = setup(t);
  const r = setRoleModel(db, "architect", "claude-haiku-5-5", T1);
  assert.equal(r.model, "claude-haiku-5-5");
  assert.equal(r.model_name, "Haiku");
  assert.equal(getRoleModel(db, "architect").model, "claude-haiku-5-5");
  assert.equal((db.prepare("SELECT updated FROM role_models WHERE role_key = 'architect'").get() as { updated: string }).updated, T1);
  const codexModel = db.prepare("SELECT model_id FROM models WHERE engine <> 'claude' LIMIT 1").get() as { model_id: string } | undefined;
  if (codexModel) assert.throws(() => setRoleModel(db, "architect", codexModel.model_id), isDbError("invalid"));
  assert.throws(() => setRoleModel(db, "architect", "gpt-5"), isDbError("invalid"));
  assert.throws(() => setRoleModel(db, "architect", "claude-opus-9"), isDbError("invalid"));
  assert.throws(() => setRoleModel(db, "architect", " "), isDbError("invalid"));
  assert.throws(() => setRoleModel(db, "nobody", "claude-opus-5-5"), isDbError("not_found"));
  assert.equal(getRoleModel(db, "architect").model, "claude-haiku-5-5");
  // роль без строки получает её при первой записи
  insertRole(db, { key: "lawyer", title: "Юрист", rights: "worker", summary: "", instruction: "" });
  assert.equal(setRoleModel(db, "lawyer", "claude-opus-5-5", T1).model, "claude-opus-5-5");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM role_models WHERE role_key = 'lawyer'"), 1);
});

test("addChatRole: до CHAT_ROLES_MAX, повтор — conflict, нет чата или роли — not_found", (t) => {
  const { db, mkChat } = setup(t);
  const chat = mkChat();
  const first = addChatRole(db, chat, "growth", T1);
  assert.deepEqual(first, {
    chat_id: chat,
    role_key: "growth",
    title: "Маркетинг / Growth",
    short_title: "Маркетинг",
    engine: "claude",
    model: "claude-fable-5-2",
    model_name: "Fable",
    source: "default",
  });
  assert.throws(() => addChatRole(db, chat, "growth"), isDbError("conflict"));
  for (const k of ["architect", "backend", "support"]) addChatRole(db, chat, k, T1);
  assert.throws(() => addChatRole(db, chat, "qa"), isDbError("conflict"));
  assert.deepEqual(listChatRoles(db, chat).map((r) => r.role_key), ["growth", "architect", "backend", "support"]);
  assert.throws(() => addChatRole(db, 999, "qa"), isDbError("not_found"));
  assert.throws(() => addChatRole(db, chat, "nobody"), isDbError("not_found"));
  assert.throws(() => addChatRole(db, chat, "growth", "сейчас"), isDbError("invalid"));
  // предел — на чат: в другом чате те же роли можно
  const other = mkChat();
  addChatRole(db, other, "growth");
  assert.equal(listChatRoles(db, other).length, 1);
  // UNIQUE в базе, даже мимо проверки кода
  assert.throws(() => db.prepare("INSERT INTO chat_roles (chat_id, role_key, created) VALUES (?, 'growth', ?)").run(chat, T1), /UNIQUE/);
  // seen_id новой роли — 0, сессии нет
  assert.deepEqual(getChatRoleSession(db, chat, "growth"), { session_id: null, model: null, seen_id: 0 });
});

test("removeChatRole: убирает только из своего чата; повтор — false", (t) => {
  const { db, mkChat } = setup(t);
  const a = mkChat();
  const b = mkChat();
  addChatRole(db, a, "qa");
  addChatRole(db, b, "qa");
  assert.equal(removeChatRole(db, a, "qa"), true);
  assert.equal(removeChatRole(db, a, "qa"), false);
  assert.equal(getChatRole(db, a, "qa"), undefined);
  assert.ok(getChatRole(db, b, "qa"));
});

test("каскады: удаление чата и удаление роли из справочника удаляют chat_roles", (t) => {
  const { db, mkChat } = setup(t);
  const a = mkChat();
  const b = mkChat();
  addChatRole(db, a, "qa");
  addChatRole(db, a, "architect");
  addChatRole(db, b, "architect");
  db.prepare("DELETE FROM chats WHERE id = ?").run(a);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM chat_roles WHERE chat_id = ?", a), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM chat_roles WHERE chat_id = ?", b), 1);
  const role = getRoleByKey(db, "architect")!;
  assert.equal(deleteRole(db, role.id), true);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM chat_roles"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM role_models WHERE role_key = 'architect'"), 0);
});

test("setChatRoleModel: замена в чате сбрасывает сессию; null возвращает модель из таблицы", (t) => {
  const { db, mkChat } = setup(t);
  const chat = mkChat();
  addChatRole(db, chat, "architect");
  assert.equal(setChatRoleSession(db, chat, "architect", { session_id: "s-1", model: "claude-opus-5-5" }), true);
  markRoleSeen(db, chat, "architect", 5);
  const changed = setChatRoleModel(db, chat, "architect", "claude-haiku-5-5")!;
  assert.equal(changed.model, "claude-haiku-5-5");
  assert.equal(changed.model_name, "Haiku");
  assert.equal(changed.source, "chat");
  // сессия сброшена, прочитанное — нет
  assert.deepEqual(getChatRoleSession(db, chat, "architect"), { session_id: null, model: null, seen_id: 5 });
  // глобальная смена не трогает замену в чате
  setRoleModel(db, "architect", "claude-sonnet-5-5");
  assert.equal(getChatRole(db, chat, "architect")!.model, "claude-haiku-5-5");
  setChatRoleSession(db, chat, "architect", { session_id: "s-2", model: "claude-haiku-5-5" });
  const back = setChatRoleModel(db, chat, "architect", null)!;
  assert.equal(back.model, "claude-sonnet-5-5");
  assert.equal(back.source, "default");
  assert.equal(getChatRoleSession(db, chat, "architect")!.session_id, null);
  // то же значение повторно — сессия цела (и null, и та же модель)
  setChatRoleSession(db, chat, "architect", { session_id: "s-3", model: "claude-sonnet-5-5" });
  setChatRoleModel(db, chat, "architect", null);
  assert.deepEqual(getChatRoleSession(db, chat, "architect"), { session_id: "s-3", model: "claude-sonnet-5-5", seen_id: 5 });
  setChatRoleModel(db, chat, "architect", "claude-haiku-5-5");
  setChatRoleSession(db, chat, "architect", { session_id: "s-5", model: "claude-haiku-5-5" });
  setChatRoleModel(db, chat, "architect", "claude-haiku-5-5");
  assert.equal(getChatRoleSession(db, chat, "architect")!.session_id, "s-5");
  setChatRoleModel(db, chat, "architect", null);
  assert.equal(getChatRoleSession(db, chat, "architect")!.session_id, null);
  // неверная модель — ошибка, сессия цела
  setChatRoleSession(db, chat, "architect", { session_id: "s-4", model: "claude-sonnet-5-5" });
  assert.throws(() => setChatRoleModel(db, chat, "architect", "gpt-5"), isDbError("invalid"));
  assert.equal(getChatRoleSession(db, chat, "architect")!.session_id, "s-4");
  assert.equal(setChatRoleModel(db, chat, "qa", null), undefined);
});

test("сессия и markRoleSeen: отметка только вперёд; роли нет в чате — false/undefined", (t) => {
  const { db, mkChat } = setup(t);
  const chat = mkChat();
  addChatRole(db, chat, "qa");
  assert.equal(markRoleSeen(db, chat, "qa", 10), true);
  assert.equal(markRoleSeen(db, chat, "qa", 4), true);
  assert.equal(getChatRoleSession(db, chat, "qa")!.seen_id, 10);
  assert.equal(markRoleSeen(db, chat, "qa", 11), true);
  assert.equal(getChatRoleSession(db, chat, "qa")!.seen_id, 11);
  assert.throws(() => markRoleSeen(db, chat, "qa", -1), isDbError("invalid"));
  assert.throws(() => markRoleSeen(db, chat, "qa", 1.5), isDbError("invalid"));
  assert.equal(markRoleSeen(db, chat, "backend", 3), false);
  assert.equal(getChatRoleSession(db, chat, "backend"), undefined);
  assert.equal(setChatRoleSession(db, chat, "backend", { session_id: "x", model: "m" }), false);
  assert.throws(() => setChatRoleSession(db, chat, "qa", { session_id: "", model: "m" }), isDbError("invalid"));
  assert.equal(setChatRoleSession(db, chat, "qa", { session_id: "s", model: "claude-sonnet-5-5" }), true);
  assert.deepEqual(getChatRoleSession(db, chat, "qa"), { session_id: "s", model: "claude-sonnet-5-5", seen_id: 11 });
  assert.equal(setChatRoleSession(db, chat, "qa", { session_id: null, model: null }), true);
  assert.equal(getChatRoleSession(db, chat, "qa")!.session_id, null);
});

test("chatMessagesAfter: после afterId от старых к новым, лишние старые — в skipped, чужой чат не виден", (t) => {
  const { db, mkChat } = setup(t);
  const chat = mkChat();
  const other = mkChat();
  assert.deepEqual(chatMessagesAfter(db, chat, 0, 10), { items: [], skipped: 0 });
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    ids.push(addChatMessage(db, { chat_id: chat, author: "owner", text: `m${i}`, time: T1 }).id);
    addChatMessage(db, { chat_id: other, author: "owner", text: `o${i}`, time: T1 });
  }
  const crit = addChatMessage(db, {
    chat_id: chat,
    author: "role:architect",
    role_key: "architect",
    model: "claude-opus-5-5",
    kind: "critique",
    text: "критика",
    time: T1,
  });
  const all = chatMessagesAfter(db, chat, 0, 10);
  assert.deepEqual(all.items.map((m) => m.text), ["m0", "m1", "m2", "m3", "m4", "критика"]);
  assert.equal(all.skipped, 0);
  assert.equal(all.items.at(-1)!.id, crit.id);
  assert.equal(all.items.at(-1)!.author, "role:architect");
  const tail = chatMessagesAfter(db, chat, ids[0]!, 2);
  assert.deepEqual(tail.items.map((m) => m.text), ["m4", "критика"]);
  assert.equal(tail.skipped, 3);
  assert.deepEqual(chatMessagesAfter(db, chat, crit.id, 5), { items: [], skipped: 0 });
  assert.throws(() => chatMessagesAfter(db, chat, -1, 5), isDbError("invalid"));
  assert.throws(() => chatMessagesAfter(db, chat, 0, 0), isDbError("invalid"));
  assert.throws(() => chatMessagesAfter(db, chat, 0, CHAT_PAGE_MAX + 1), isDbError("invalid"));
});
