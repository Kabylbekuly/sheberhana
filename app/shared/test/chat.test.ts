import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CHAT_DEFAULT_TITLE,
  CHAT_PAGE_MAX,
  CHAT_REPLY_MAX,
  CHAT_TEXT_MAX,
  CHAT_TITLE_MAX,
  ChatAuthorSchema,
  ChatMessageKindSchema,
  ChatMessagePageSchema,
  ChatMessageSchema,
  ChatSchema,
  ChatSettingsSchema,
  ChatTurnStateSchema,
  ChatViewSchema,
  CreateChatSchema,
  PostChatMessageSchema,
  ServerEventSchema,
  UpdateChatSchema,
  UpdateChatSettingsSchema,
} from "../src/index.ts";
import type { ChatMessage, Chat } from "../src/index.ts";

const S0 = "2026-12-03 10:00:00";
const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => assert.equal(s.safeParse(v).success, true, JSON.stringify(v).slice(0, 200));
const bad = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => assert.equal(s.safeParse(v).success, false, JSON.stringify(v).slice(0, 200));

const CHAT: Chat = { id: 1, project_id: 2, title: "План", agent_id: null, archived: false, created: S0, updated: S0 };
const MSG: ChatMessage = { id: 5, chat_id: 1, author: "owner", role_key: null, model: null, kind: "message", text: "привет", run_id: null, created: S0 };

test("константы чата", () => {
  assert.equal(CHAT_TITLE_MAX, 120);
  assert.equal(CHAT_TEXT_MAX, 20_000);
  assert.equal(CHAT_REPLY_MAX, 100_000);
  assert.equal(CHAT_DEFAULT_TITLE, "Новый чат");
  assert.equal(CHAT_PAGE_MAX, 200);
});

test("chat.ts не импортирует room.ts и orchestra.ts", () => {
  const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from "\.\/(room|orchestra)\.ts"/);
});

test("ChatMessageKindSchema: message, system, card и critique, неизвестный вид отвергается", () => {
  ok(ChatMessageKindSchema, "message");
  ok(ChatMessageKindSchema, "system");
  ok(ChatMessageKindSchema, "card");
  ok(ChatMessageKindSchema, "critique");
  bad(ChatMessageKindSchema, "review");
  bad(ChatMessageKindSchema, "");
});

test("ChatAuthorSchema: owner, system, agent:<id>, role:<ключ>", () => {
  for (const v of ["owner", "system", "agent:1", "agent:42", "role:architect", "role:qa-lead", "role:a1"]) ok(ChatAuthorSchema, v);
  for (const v of ["agent:0x", "agent:0", "agent:", "agent:-1", "agent:1 ", "Owner", "owner2", "agent:1.5", ""]) bad(ChatAuthorSchema, v);
  for (const v of ["role:", "role:Architect", "role:1qa", "role:-qa", "role:qa_lead", "role:qa ", "role:архитектор"]) bad(ChatAuthorSchema, v);
});

test("ChatSchema и ChatViewSchema", () => {
  ok(ChatSchema, CHAT);
  ok(ChatSchema, { ...CHAT, agent_id: 3, archived: true });
  ok(ChatSchema, { ...CHAT, title: "x".repeat(CHAT_TITLE_MAX) });
  bad(ChatSchema, { ...CHAT, title: "x".repeat(CHAT_TITLE_MAX + 1) });
  bad(ChatSchema, { ...CHAT, archived: undefined });
  bad(ChatSchema, { ...CHAT, created: "2026-12-03 10:00" });
  const view = { ...CHAT, agent_name: "main", engine: "claude", model: "opus", spent_usd: 0.1 + 0.2 };
  ok(ChatViewSchema, view);
  ok(ChatViewSchema, { ...view, agent_name: null, engine: null, model: null, spent_usd: 0 });
  bad(ChatViewSchema, { ...view, spent_usd: -0.01 });
  bad(ChatViewSchema, CHAT);
});

test("ChatMessageSchema и ChatMessagePageSchema", () => {
  ok(ChatMessageSchema, MSG);
  ok(ChatMessageSchema, { ...MSG, author: "agent:3", role_key: "reviewer", model: "opus", kind: "system", run_id: 9 });
  ok(ChatMessageSchema, { ...MSG, text: "x".repeat(CHAT_REPLY_MAX) });
  bad(ChatMessageSchema, { ...MSG, text: "x".repeat(CHAT_REPLY_MAX + 1) });
  ok(ChatMessageSchema, { ...MSG, author: "system", kind: "card", text: '{"type":"task","link_id":1}' });
  ok(ChatMessageSchema, { ...MSG, author: "role:architect", role_key: "architect", model: "claude-opus-5-5", kind: "critique" });
  bad(ChatMessageSchema, { ...MSG, kind: "review" });
  bad(ChatMessageSchema, { ...MSG, author: "agent:0x" });
  ok(ChatMessagePageSchema, { items: [MSG], next_before: 5 });
  ok(ChatMessagePageSchema, { items: [], next_before: null });
  ok(ChatMessagePageSchema, { items: Array.from({ length: CHAT_PAGE_MAX }, () => MSG), next_before: null });
  bad(ChatMessagePageSchema, { items: Array.from({ length: CHAT_PAGE_MAX + 1 }, () => MSG), next_before: null });
  bad(ChatMessagePageSchema, { items: [] });
});

test("CreateChatSchema: название обрезается, 1..CHAT_TITLE_MAX, оба поля необязательны", () => {
  assert.deepEqual(CreateChatSchema.parse({}), {});
  assert.deepEqual(CreateChatSchema.parse({ title: "  План  ", agent_id: 3 }), { title: "План", agent_id: 3 });
  ok(CreateChatSchema, { title: "x".repeat(CHAT_TITLE_MAX) });
  ok(CreateChatSchema, { title: ` ${"x".repeat(CHAT_TITLE_MAX)} ` });
  bad(CreateChatSchema, { title: "x".repeat(CHAT_TITLE_MAX + 1) });
  bad(CreateChatSchema, { title: "   " });
  bad(CreateChatSchema, { agent_id: 0 });
  bad(CreateChatSchema, { agent_id: "3" });
});

test("UpdateChatSchema: хотя бы одно поле, agent_id можно сбросить в null", () => {
  bad(UpdateChatSchema, {});
  ok(UpdateChatSchema, { title: "Новое" });
  ok(UpdateChatSchema, { archived: false });
  ok(UpdateChatSchema, { agent_id: null });
  ok(UpdateChatSchema, { agent_id: 4 });
  bad(UpdateChatSchema, { title: "" });
  bad(UpdateChatSchema, { title: "x".repeat(CHAT_TITLE_MAX + 1) });
  bad(UpdateChatSchema, { archived: "yes" });
});

test("PostChatMessageSchema: текст обрезается, 1..CHAT_TEXT_MAX", () => {
  assert.equal(PostChatMessageSchema.parse({ text: "  привет\n" }).text, "привет");
  ok(PostChatMessageSchema, { text: "x".repeat(CHAT_TEXT_MAX) });
  bad(PostChatMessageSchema, { text: "x".repeat(CHAT_TEXT_MAX + 1) });
  bad(PostChatMessageSchema, { text: " \n\t" });
  bad(PostChatMessageSchema, {});
});

test("ChatSettingsSchema и UpdateChatSettingsSchema", () => {
  ok(ChatSettingsSchema, { agent_id: null, main_agent_id: 2 });
  ok(ChatSettingsSchema, { agent_id: 2, main_agent_id: 2 });
  ok(ChatSettingsSchema, { agent_id: null, main_agent_id: null });
  bad(ChatSettingsSchema, { agent_id: null });
  ok(UpdateChatSettingsSchema, { agent_id: null });
  ok(UpdateChatSettingsSchema, { agent_id: 7 });
  bad(UpdateChatSettingsSchema, {});
  bad(UpdateChatSettingsSchema, { agent_id: -1 });
});

test("ChatTurnStateSchema", () => {
  ok(ChatTurnStateSchema, { chat_id: 1, state: "idle", run_id: null, queued: 0 });
  ok(ChatTurnStateSchema, { chat_id: 1, state: "running", run_id: 3, queued: 2 });
  bad(ChatTurnStateSchema, { chat_id: 1, state: "waiting", run_id: null, queued: 0 });
  bad(ChatTurnStateSchema, { chat_id: 1, state: "idle", run_id: null, queued: -1 });
  bad(ChatTurnStateSchema, { chat_id: 1, state: "idle", run_id: null, queued: 1.5 });
});

test("события chat.* проходят через ServerEventSchema", () => {
  ok(ServerEventSchema, { type: "chat.changed", project_id: 2, chat: CHAT });
  bad(ServerEventSchema, { type: "chat.changed", chat: CHAT });

  ok(ServerEventSchema, { type: "chat.message", project_id: 2, chat_id: 1, message: MSG });
  ok(ServerEventSchema, { type: "chat.message", project_id: 2, chat_id: 1, message: { ...MSG, kind: "critique" } });
  bad(ServerEventSchema, { type: "chat.message", project_id: 2, chat_id: 1, message: { ...MSG, kind: "review" } });

  const step = { type: "chat.step", project_id: 2, chat_id: 1, run_id: 3, step: { kind: "read", text: "a.ts", at: S0 } };
  ok(ServerEventSchema, step);
  ok(ServerEventSchema, { ...step, step: null, text: "x".repeat(4000) });
  bad(ServerEventSchema, { ...step, text: "x".repeat(4001) });
  bad(ServerEventSchema, { ...step, run_id: undefined });

  const turn = { type: "chat.turn", project_id: 2, chat_id: 1, state: "running", run_id: 3, queued: 1 };
  const parsed = ServerEventSchema.parse(turn);
  assert.equal(parsed.type, "chat.turn");
  ok(ServerEventSchema, { ...turn, state: "idle", run_id: null, queued: 0 });
  bad(ServerEventSchema, { ...turn, project_id: undefined });
});
