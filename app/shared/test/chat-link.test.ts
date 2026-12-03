import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_EXCERPT_MAX,
  CHAT_SELECTION_MAX,
  ChatCardSchema,
  ChatLinkKindSchema,
  ChatLinkSchema,
  ChatLinkStatusSchema,
  ChatLinksViewSchema,
  ChatSelectionSchema,
  ServerEventSchema,
  chatCardSummary,
  parseChatCard,
} from "../src/index.ts";
import type { ChatCard, ChatLink } from "../src/index.ts";

const S0 = "2026-12-03 10:00:00";
const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => assert.equal(s.safeParse(v).success, true, JSON.stringify(v).slice(0, 200));
const bad = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => assert.equal(s.safeParse(v).success, false, JSON.stringify(v).slice(0, 200));

const LINK: ChatLink = {
  id: 1,
  chat_id: 2,
  project_id: 3,
  kind: "task",
  status: "linked",
  message_ids: [4, 5],
  excerpt: "",
  request_message_id: null,
  task_id: "SPR-1-SERVER-X",
  plan_id: null,
  card_message_id: null,
  error: "",
  created: S0,
  updated: S0,
};

test("виды и статусы связи", () => {
  assert.deepEqual(ChatLinkKindSchema.options, ["task", "plan"]);
  assert.deepEqual(ChatLinkStatusSchema.options, ["drafting", "linked", "queued", "planning", "failed"]);
  ok(ChatLinkSchema, LINK);
  ok(ChatLinkSchema, { ...LINK, kind: "plan", status: "planning", task_id: null, plan_id: 7, message_ids: [] });
  bad(ChatLinkSchema, { ...LINK, kind: "critique" });
  bad(ChatLinkSchema, { ...LINK, status: "done" });
  bad(ChatLinkSchema, { ...LINK, message_ids: [0] });
  bad(ChatLinkSchema, { ...LINK, excerpt: "x".repeat(CHAT_EXCERPT_MAX + 1) });
});

test("ChatCardSchema: четыре вида карточек", () => {
  const cards: ChatCard[] = [
    { type: "task", link_id: 1 },
    { type: "plan", link_id: 2 },
    { type: "confirm", key_id: 3 },
    { type: "question", task_id: "SPR-1-SERVER-X", event_id: 4 },
  ];
  for (const c of cards) ok(ChatCardSchema, c);
  bad(ChatCardSchema, { type: "task", key_id: 1 });
  bad(ChatCardSchema, { type: "question", task_id: "SPR-1-SERVER-X" });
  bad(ChatCardSchema, { type: "critique", link_id: 1 });
});

test("parseChatCard: карточка из текста, битый текст — null без исключения", () => {
  assert.deepEqual(parseChatCard('{"type":"plan","link_id":9}'), { type: "plan", link_id: 9 });
  assert.deepEqual(parseChatCard(JSON.stringify({ type: "question", task_id: "SPR-1-SERVER-X", event_id: 3, extra: 1 })), {
    type: "question",
    task_id: "SPR-1-SERVER-X",
    event_id: 3,
  });
  for (const t of ["", "{", "null", "[]", "42", '"task"', '{"type":"task"}', '{"type":"x","link_id":1}', "привет", "\u0000"]) {
    assert.equal(parseChatCard(t), null, t);
  }
  assert.equal(parseChatCard(undefined), null);
  assert.equal(parseChatCard(5), null);
});

test("chatCardSummary: строка для треда у каждого вида", () => {
  assert.match(chatCardSummary({ type: "task", link_id: 1 }), /задача.*1/);
  assert.match(chatCardSummary({ type: "plan", link_id: 2 }), /план.*2/);
  assert.match(chatCardSummary({ type: "confirm", key_id: 3 }), /подтверждение.*3/);
  assert.match(chatCardSummary({ type: "question", task_id: "SPR-1-SERVER-X", event_id: 4 }), /вопрос.*SPR-1-SERVER-X/);
  assert.doesNotMatch(chatCardSummary({ type: "task", link_id: 1 }), /[{}]/);
});

test("ChatSelectionSchema: 1..50 положительных id, отрывок до 5000, режим task|plan", () => {
  ok(ChatSelectionSchema, { message_ids: [1], mode: "task" });
  ok(ChatSelectionSchema, { message_ids: Array.from({ length: CHAT_SELECTION_MAX }, (_, i) => i + 1), excerpt: "x".repeat(CHAT_EXCERPT_MAX), mode: "plan" });
  bad(ChatSelectionSchema, { message_ids: [], mode: "task" });
  bad(ChatSelectionSchema, { message_ids: Array.from({ length: CHAT_SELECTION_MAX + 1 }, (_, i) => i + 1), mode: "task" });
  bad(ChatSelectionSchema, { message_ids: [0], mode: "task" });
  bad(ChatSelectionSchema, { message_ids: [1.5], mode: "task" });
  bad(ChatSelectionSchema, { message_ids: [1], excerpt: "x".repeat(CHAT_EXCERPT_MAX + 1), mode: "task" });
  bad(ChatSelectionSchema, { message_ids: [1], mode: "card" });
});

test("ChatLinksViewSchema: задача с вопросом, план с задачами, подтверждения", () => {
  const task = { id: "SPR-1-SERVER-X", title: "x", status: "review", area: "SERVER", complexity: null, merged: "abc", question: { question: "Да?", options: ["да"] } };
  ok(ChatLinksViewSchema, {
    links: [
      { ...LINK, task, plan: null },
      { ...LINK, id: 2, kind: "plan", task_id: null, plan_id: 7, task: null, plan: { id: 7, status: "approved", title: "План", tasks: [task] } },
    ],
    confirms: [{ key_id: 1, requests: [{ id: 1, tool: "create_task", args: { a: 1 }, status: "pending", result: "" }] }],
  });
  ok(ChatLinksViewSchema, { links: [], confirms: [] });
  bad(ChatLinksViewSchema, { links: [LINK], confirms: [] });
  bad(ChatLinksViewSchema, { links: [{ ...LINK, task: { ...task, status: "merged" }, plan: null }], confirms: [] });
});

test("событие chat.cards", () => {
  const e = ServerEventSchema.parse({ type: "chat.cards", project_id: 1, chat_id: 2 });
  assert.equal(e.type, "chat.cards");
  assert.equal(ServerEventSchema.safeParse({ type: "chat.cards", project_id: 1 }).success, false);
});
