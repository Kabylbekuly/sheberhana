import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, ChatRoleSchema, CreateProjectSchema, RoleModelSchema, ServerEventSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { PHONE_ACTOR } from "../src/api/pair.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getChatRoleSession, setChatRoleSession } from "../src/db/chat-roles.ts";
import { createChat, updateChat } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { deleteRole, getRoleByKey } from "../src/db/roles.ts";

// Роли чата через API (SPR-60-SERVER-CHAT_ROLES_STORE): /api/role-models и /api/projects/:pid/chats/:id/roles.

const TOKEN = "t";

function setup(t: { after: (fn: () => Promise<void> | void) => void }) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  t.after(() => app.close());
  app.addHook("onRequest", async (req) => {
    if (req.headers["x-test-actor"] === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
  });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-12-07 10:00").id;
  const pid = mk("demo");
  const otherPid = mk("other");
  const agent = insertAgent(db, { name: "lead", role: "lead", engine: "claude", model: "claude-opus-5-5", allowed_commands: [] });
  const chat = createChat(db, { project_id: pid, agent_id: agent.id }).id;
  const req = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown, actor?: "phone") => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const roles = `/api/projects/${pid}/chats/${chat}/roles`;
  return { db, app, events, pid, otherPid, chat, agent, req, roles };
}

const errOf = (body: unknown) => ApiErrorSchema.parse(body);
const changedCount = (events: ServerEvent[]) => events.filter((e) => e.type === "chat.changed").length;

test("GET /api/role-models: все роли с моделью; с телефона — 403", async (t) => {
  const s = setup(t);
  const r = await s.req("GET", "/api/role-models");
  assert.equal(r.status, 200);
  const list = RoleModelSchema.array().parse(r.body);
  const by = new Map(list.map((m) => [m.role_key, m]));
  assert.equal(by.get("architect")!.model, "claude-opus-5-5");
  assert.equal(by.get("growth")!.model, "claude-fable-5-2");
  assert.equal(by.get("backend")!.model, "claude-sonnet-5-5");
  assert.equal(by.get("support")!.model, "claude-sonnet-5-5");
  assert.ok(list.every((m) => m.engine === "claude"));
  const phone = await s.req("GET", "/api/role-models", undefined, "phone");
  assert.equal(phone.status, 403);
});

test("PUT /api/role-models/:key: не Claude или не из каталога — 400, нет роли — 404, Haiku — 200 и видно в GET", async (t) => {
  const s = setup(t);
  for (const model of ["gpt-5", "claude-opus-9", ""]) {
    const r = await s.req("PUT", "/api/role-models/architect", { model });
    assert.equal(r.status, 400, model);
  }
  const nonClaude = s.db.prepare("SELECT model_id FROM models WHERE engine <> 'claude' LIMIT 1").get() as { model_id: string } | undefined;
  if (nonClaude) assert.equal((await s.req("PUT", "/api/role-models/architect", { model: nonClaude.model_id })).status, 400);
  assert.equal((await s.req("PUT", "/api/role-models/architect", {})).status, 400);
  assert.equal((await s.req("PUT", "/api/role-models/nobody", { model: "claude-haiku-5-5" })).status, 404);
  assert.equal((await s.req("PUT", "/api/role-models/BAD%20KEY", { model: "claude-haiku-5-5" })).status, 404);
  const ok = await s.req("PUT", "/api/role-models/architect", { model: "claude-haiku-5-5" });
  assert.equal(ok.status, 200);
  assert.equal(RoleModelSchema.parse(ok.body).model_name, "Haiku");
  const list = RoleModelSchema.array().parse((await s.req("GET", "/api/role-models")).body);
  assert.equal(list.find((m) => m.role_key === "architect")!.model, "claude-haiku-5-5");
});

test("роли чата: добавить, список, пятая и повтор — 409, нет роли — 404, chat.changed на каждое изменение", async (t) => {
  const s = setup(t);
  assert.deepEqual((await s.req("GET", s.roles)).body, []);
  const added = await s.req("POST", s.roles, { role_key: "growth" });
  assert.equal(added.status, 201);
  const g = ChatRoleSchema.parse(added.body);
  assert.equal(g.short_title, "Маркетинг");
  assert.equal(g.model, "claude-fable-5-2");
  assert.equal(g.source, "default");
  assert.equal(changedCount(s.events), 1);
  const dup = await s.req("POST", s.roles, { role_key: "growth" });
  assert.equal(dup.status, 409);
  assert.match(errOf(dup.body).message, /уже в чате/);
  for (const k of ["architect", "backend", "support"]) assert.equal((await s.req("POST", s.roles, { role_key: k })).status, 201);
  const fifth = await s.req("POST", s.roles, { role_key: "qa" });
  assert.equal(fifth.status, 409);
  assert.equal((await s.req("POST", s.roles, { role_key: "nobody" })).status, 404);
  assert.equal((await s.req("POST", s.roles, { role_key: "Bad Key" })).status, 400);
  assert.equal((await s.req("POST", s.roles, {})).status, 400);
  assert.equal(changedCount(s.events), 4);
  const list = ChatRoleSchema.array().parse((await s.req("GET", s.roles)).body);
  assert.deepEqual(list.map((r) => r.role_key), ["growth", "architect", "backend", "support"]);
  // с телефона список читается (запись телефону закрывает PHONE_WRITE_ALLOW в app.ts по куке пары — не этот маршрут)
  assert.equal((await s.req("GET", s.roles, undefined, "phone")).status, 200);
});

test("нет проекта или чата, чужой проект, неверный id — 404/400", async (t) => {
  const s = setup(t);
  assert.equal((await s.req("GET", `/api/projects/999/chats/${s.chat}/roles`)).status, 404);
  assert.equal((await s.req("GET", `/api/projects/${s.pid}/chats/999/roles`)).status, 404);
  assert.equal((await s.req("GET", `/api/projects/${s.otherPid}/chats/${s.chat}/roles`)).status, 404);
  assert.equal((await s.req("POST", `/api/projects/${s.otherPid}/chats/${s.chat}/roles`, { role_key: "qa" })).status, 404);
  assert.equal((await s.req("GET", `/api/projects/x/chats/${s.chat}/roles`)).status, 400);
  assert.equal((await s.req("PATCH", `${s.roles}/qa`, { model: null })).status, 404);
  assert.equal((await s.req("DELETE", `${s.roles}/qa`)).status, 404);
  assert.equal(changedCount(s.events), 0);
});

test("PATCH роли в чате: замена модели сбрасывает сессию, null — модель из таблицы, не Claude — 400", async (t) => {
  const s = setup(t);
  await s.req("POST", s.roles, { role_key: "architect" });
  setChatRoleSession(s.db, s.chat, "architect", { session_id: "s-1", model: "claude-opus-5-5" });
  const r = await s.req("PATCH", `${s.roles}/architect`, { model: "claude-haiku-5-5" });
  assert.equal(r.status, 200);
  const role = ChatRoleSchema.parse(r.body);
  assert.equal(role.model, "claude-haiku-5-5");
  assert.equal(role.source, "chat");
  assert.equal(getChatRoleSession(s.db, s.chat, "architect")!.session_id, null);
  setChatRoleSession(s.db, s.chat, "architect", { session_id: "s-2", model: "claude-haiku-5-5" });
  assert.equal((await s.req("PATCH", `${s.roles}/architect`, { model: "gpt-5" })).status, 400);
  assert.equal((await s.req("PATCH", `${s.roles}/architect`, {})).status, 400);
  assert.equal(getChatRoleSession(s.db, s.chat, "architect")!.session_id, "s-2");
  const back = ChatRoleSchema.parse((await s.req("PATCH", `${s.roles}/architect`, { model: null })).body);
  assert.equal(back.model, "claude-opus-5-5");
  assert.equal(back.source, "default");
  assert.equal(getChatRoleSession(s.db, s.chat, "architect")!.session_id, null);
  assert.equal(changedCount(s.events), 3);
});

test("DELETE роли из чата: 204, повтор — 404; удаление роли из справочника убирает её из чата", async (t) => {
  const s = setup(t);
  await s.req("POST", s.roles, { role_key: "qa" });
  await s.req("POST", s.roles, { role_key: "architect" });
  const del = await s.req("DELETE", `${s.roles}/qa`);
  assert.equal(del.status, 204);
  assert.equal((await s.req("DELETE", `${s.roles}/qa`)).status, 404);
  deleteRole(s.db, getRoleByKey(s.db, "architect")!.id);
  assert.deepEqual((await s.req("GET", s.roles)).body, []);
});

test("архивный чат: добавить, заменить модель и убрать роль — 409, читать можно", async (t) => {
  const s = setup(t);
  await s.req("POST", s.roles, { role_key: "qa" });
  updateChat(s.db, s.pid, s.chat, { archived: true });
  const before = changedCount(s.events);
  const add = await s.req("POST", s.roles, { role_key: "architect" });
  assert.equal(add.status, 409);
  assert.match(errOf(add.body).message, /в архиве/);
  assert.equal((await s.req("PATCH", `${s.roles}/qa`, { model: null })).status, 409);
  assert.equal((await s.req("DELETE", `${s.roles}/qa`)).status, 409);
  assert.equal((await s.req("GET", s.roles)).status, 200);
  assert.equal(changedCount(s.events), before);
});
