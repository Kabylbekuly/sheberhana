import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AddChatRoleSchema,
  CHAT_ROLES_MAX,
  ChatCritiqueStateSchema,
  ChatRoleSchema,
  ROLE_MODEL_DEFAULT,
  ROLE_MODEL_ENGINE,
  RoleModelSchema,
  STARTUP_ROLES,
  ServerEventSchema,
  SetRoleModelSchema,
  StartCritiqueSchema,
  UpdateChatRoleSchema,
  chatModelLabel,
  parseRoleMentions,
  roleShortTitle,
} from "../src/index.ts";

// Роли чата (SPR-60-SERVER-CHAT_ROLES_STORE): схемы, короткие названия, имена моделей, упоминания @роли.

const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, true, JSON.stringify(v).slice(0, 200));
const bad = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, false, JSON.stringify(v).slice(0, 200));

const ROLES = STARTUP_ROLES.map((r) => ({ key: r.key, title: r.title }));

test("константы", () => {
  assert.equal(CHAT_ROLES_MAX, 4);
  assert.equal(ROLE_MODEL_ENGINE, "claude");
  assert.equal(ROLE_MODEL_DEFAULT, "claude-sonnet-5-5");
});

test("RoleModelSchema и SetRoleModelSchema", () => {
  const rm = { role_key: "architect", title: "Архитектор", engine: "claude", model: "claude-opus-5-5", model_name: "Opus" };
  ok(RoleModelSchema, rm);
  bad(RoleModelSchema, { ...rm, role_key: "Architect" });
  bad(RoleModelSchema, { ...rm, model: "" });
  ok(SetRoleModelSchema, { model: "claude-haiku-5-5" });
  assert.equal(SetRoleModelSchema.parse({ model: "  claude-haiku-5-5 " }).model, "claude-haiku-5-5");
  bad(SetRoleModelSchema, { model: "  " });
  bad(SetRoleModelSchema, { model: null });
  bad(SetRoleModelSchema, {});
});

test("ChatRoleSchema, AddChatRoleSchema, UpdateChatRoleSchema", () => {
  const cr = {
    chat_id: 1,
    role_key: "growth",
    title: "Маркетинг / Growth",
    short_title: "Маркетинг",
    engine: "claude",
    model: "claude-fable-5-2",
    model_name: "Fable",
    source: "default",
  };
  ok(ChatRoleSchema, cr);
  ok(ChatRoleSchema, { ...cr, source: "chat" });
  bad(ChatRoleSchema, { ...cr, source: "agent" });
  bad(ChatRoleSchema, { ...cr, chat_id: 0 });
  ok(AddChatRoleSchema, { role_key: "qa-lead" });
  bad(AddChatRoleSchema, { role_key: "qa lead" });
  bad(AddChatRoleSchema, {});
  ok(UpdateChatRoleSchema, { model: null });
  ok(UpdateChatRoleSchema, { model: "claude-opus-5-5" });
  bad(UpdateChatRoleSchema, { model: "" });
  bad(UpdateChatRoleSchema, {});
});

test("StartCritiqueSchema: roles необязателен, 1..4 ключа", () => {
  ok(StartCritiqueSchema, {});
  ok(StartCritiqueSchema, { roles: ["architect"] });
  ok(StartCritiqueSchema, { roles: ["a", "b", "c", "d"] });
  bad(StartCritiqueSchema, { roles: [] });
  bad(StartCritiqueSchema, { roles: ["a", "b", "c", "d", "e"] });
  bad(StartCritiqueSchema, { roles: ["Bad"] });
});

test("ChatCritiqueStateSchema и событие chat.critique", () => {
  const st = { chat_id: 3, running: [{ role_key: "architect", run_id: 7 }, { role_key: "growth", run_id: null }] };
  ok(ChatCritiqueStateSchema, st);
  ok(ChatCritiqueStateSchema, { chat_id: 3, running: [] });
  bad(ChatCritiqueStateSchema, { chat_id: 3, running: Array.from({ length: 5 }, (_, i) => ({ role_key: `r${i}`, run_id: null })) });
  bad(ChatCritiqueStateSchema, { chat_id: 3, running: [{ role_key: "architect", run_id: 0 }] });
  ok(ServerEventSchema, { type: "chat.critique", project_id: 2, ...st });
  bad(ServerEventSchema, { type: "chat.critique", ...st });
  bad(ServerEventSchema, { type: "chat.critique", project_id: 2, chat_id: 3 });
});

test("roleShortTitle: часть до « / »", () => {
  assert.equal(roleShortTitle("Маркетинг / Growth"), "Маркетинг");
  assert.equal(roleShortTitle("DevOps / SRE"), "DevOps");
  assert.equal(roleShortTitle("Дизайнер UI/UX"), "Дизайнер UI/UX");
  assert.equal(roleShortTitle("Архитектор"), "Архитектор");
  assert.equal(roleShortTitle("  CTO  "), "CTO");
  assert.equal(roleShortTitle(" / X"), "/ X");
});

test("chatModelLabel: короткое имя Claude, иначе id", () => {
  assert.equal(chatModelLabel("claude-opus-5-5"), "Opus");
  assert.equal(chatModelLabel("claude-fable-5-2"), "Fable");
  assert.equal(chatModelLabel("claude-sonnet-5-5"), "Sonnet");
  assert.equal(chatModelLabel("CLAUDE-HAIKU-5-5"), "Haiku");
  assert.equal(chatModelLabel("gpt-5"), "gpt-5");
});

test("parseRoleMentions: по ключу и короткому названию, без повторов, по порядку", () => {
  assert.deepEqual(parseRoleMentions("@архитектор и @маркетинг, глянь", ROLES), ["architect", "growth"]);
  assert.deepEqual(parseRoleMentions("@кто-то посмотри", ROLES), []);
  assert.deepEqual(parseRoleMentions("@growth, @Architect и снова @архитектор", ROLES), ["growth", "architect"]);
  assert.deepEqual(parseRoleMentions("@qa-lead и @qa", ROLES), ["qa-lead", "qa"]);
  // @ внутри слова (почта) и продолжение слова не считаются упоминанием
  assert.deepEqual(parseRoleMentions("mail@architect.ru @architects @архитектора", ROLES), []);
  assert.deepEqual(parseRoleMentions("@devops: глянь", ROLES), ["devops"]);
  assert.deepEqual(parseRoleMentions("", ROLES), []);
  assert.deepEqual(parseRoleMentions("@architect", []), []);
});
