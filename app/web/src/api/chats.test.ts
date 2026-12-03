import { afterEach, expect, test, vi } from "vitest";
import type {
  Chat,
  ChatCritiqueState,
  ChatRole,
  ChatLink,
  ChatLinksView,
  ChatMessage,
  ChatMessagePage,
  ChatSettings,
  ChatTurnState,
  ChatView,
  McpRequest,
} from "@sheberhana/shared";
import * as api from "./chats.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const chat: Chat = {
  id: 5,
  project_id: 1,
  title: "Новый чат",
  agent_id: null,
  archived: false,
  created: "2026-12-03 10:00:00",
  updated: "2026-12-03 10:05:00",
};

const view: ChatView = { ...chat, agent_name: null, engine: "claude", model: "claude-haiku-5-5", spent_usd: 0.12 };

const message: ChatMessage = {
  id: 40,
  chat_id: 5,
  author: "owner",
  role_key: null,
  model: null,
  kind: "message",
  text: "привет",
  run_id: null,
  created: "2026-12-03 10:06:00",
};

const page: ChatMessagePage = { items: [message], next_before: null };

const turn: ChatTurnState = { chat_id: 5, state: "running", run_id: 9, queued: 1 };

const settings: ChatSettings = { agent_id: null, main_agent_id: 3 };

const link: ChatLink = {
  id: 7,
  chat_id: 5,
  project_id: 1,
  kind: "task",
  status: "drafting",
  message_ids: [40],
  excerpt: "привет",
  request_message_id: 41,
  task_id: null,
  plan_id: null,
  card_message_id: null,
  error: "",
  created: "2026-12-03 10:07:00",
  updated: "2026-12-03 10:07:00",
};

const links: ChatLinksView = {
  links: [{ ...link, task: null, plan: null }],
  confirms: [{ key_id: 3, requests: [{ id: 11, tool: "start_task", args: { task_id: "SPR-1" }, status: "pending", result: "" }] }],
};

const decided: McpRequest = {
  id: 11,
  key_id: 3,
  key_name: "чат 5",
  tool: "start_task",
  args: { task_id: "SPR-1" },
  project_id: 1,
  status: "approved",
  result: "запущена",
  created: "2026-12-03 10:08:00",
  decided: "2026-12-03 10:09:00",
};

checkCases([
  ["getChatLinks", () => api.getChatLinks(1, 5), "GET", `${P}/chats/5/links`, undefined, links],
  [
    "postChatSelection",
    () => api.postChatSelection(1, 5, { message_ids: [40], mode: "task" }),
    "POST",
    `${P}/chats/5/selection`,
    { message_ids: [40], mode: "task" },
    link,
  ],
  ["approveChatConfirm", () => api.approveChatConfirm(1, 5, 3), "POST", `${P}/chats/5/confirms/3/approve`, undefined, [decided]],
  [
    "rejectChatConfirm",
    () => api.rejectChatConfirm(1, 5, 3),
    "POST",
    `${P}/chats/5/confirms/3/reject`,
    undefined,
    [{ ...decided, status: "rejected", result: "" }],
  ],
]);

checkCases([
  ["listChats (не архивные)", () => api.listChats(1), "GET", `${P}/chats`, undefined, [view]],
  ["listChats (архивные)", () => api.listChats(1, true), "GET", `${P}/chats?archived=1`, undefined, [view]],
  ["createChat", () => api.createChat(1, { title: "Новый чат", agent_id: 3 }), "POST", `${P}/chats`, { title: "Новый чат", agent_id: 3 }, chat],
  ["getChat", () => api.getChat(1, 5), "GET", `${P}/chats/5`, undefined, view],
  ["updateChat (архив)", () => api.updateChat(1, 5, { archived: true }), "PATCH", `${P}/chats/5`, { archived: true }, { ...chat, archived: true }],
  ["updateChat (агент сброшен)", () => api.updateChat(1, 5, { agent_id: null }), "PATCH", `${P}/chats/5`, { agent_id: null }, chat],
  ["listChatMessages (первая страница)", () => api.listChatMessages(1, 5), "GET", `${P}/chats/5/messages`, undefined, page],
  ["listChatMessages (старее id)", () => api.listChatMessages(1, 5, 40), "GET", `${P}/chats/5/messages?before=40`, undefined, page],
  ["postChatMessage", () => api.postChatMessage(1, 5, "привет"), "POST", `${P}/chats/5/messages`, { text: "привет" }, message],
  ["stopChatTurn", () => api.stopChatTurn(1, 5), "POST", `${P}/chats/5/stop`, undefined, turn],
  ["getChatTurn", () => api.getChatTurn(1, 5), "GET", `${P}/chats/5/turn`, undefined, turn],
  ["getChatSettings", () => api.getChatSettings(1), "GET", `${P}/chat-settings`, undefined, settings],
  [
    "updateChatSettings (агент задан)",
    () => api.updateChatSettings(1, 3),
    "PUT",
    `${P}/chat-settings`,
    { agent_id: 3 },
    { agent_id: 3, main_agent_id: 3 },
  ],
  ["updateChatSettings (основная модель не задана)", () => api.updateChatSettings(1, null), "PUT", `${P}/chat-settings`, { agent_id: null }, settings],
]);

const role: ChatRole = {
  chat_id: 5,
  role_key: "architect",
  title: "Архитектор",
  short_title: "Архитектор",
  engine: "claude",
  model: "claude-opus-5-5",
  model_name: "Opus",
  source: "default",
};

const critique: ChatCritiqueState = { chat_id: 5, running: [{ role_key: "architect", run_id: 12 }] };

checkCases([
  ["listChatRoles", () => api.listChatRoles(1, 5), "GET", `${P}/chats/5/roles`, undefined, [role]],
  ["addChatRole", () => api.addChatRole(1, 5, "architect"), "POST", `${P}/chats/5/roles`, { role_key: "architect" }, role],
  [
    "updateChatRole (модель в чате)",
    () => api.updateChatRole(1, 5, "architect", "claude-fable-5-2"),
    "PATCH",
    `${P}/chats/5/roles/architect`,
    { model: "claude-fable-5-2" },
    { ...role, model: "claude-fable-5-2", model_name: "Fable", source: "chat" },
  ],
  ["updateChatRole (как в настройках)", () => api.updateChatRole(1, 5, "architect", null), "PATCH", `${P}/chats/5/roles/architect`, { model: null }, role],
  ["startCritique (все роли)", () => api.startCritique(1, 5), "POST", `${P}/chats/5/critique`, {}, critique],
  ["startCritique (одна роль)", () => api.startCritique(1, 5, ["architect"]), "POST", `${P}/chats/5/critique`, { roles: ["architect"] }, critique],
  ["getCritique", () => api.getCritique(1, 5), "GET", `${P}/chats/5/critique`, undefined, { chat_id: 5, running: [] }],
]);

test("removeChatRole — DELETE без тела, ответ 204; 404 — ApiError", async () => {
  const { calls } = mockApi({ [`DELETE ${P}/chats/5/roles/architect`]: () => new Response(null, { status: 204 }) });
  await expect(api.removeChatRole(1, 5, "architect")).resolves.toBeUndefined();
  expect(calls).toEqual([{ method: "DELETE", url: `${P}/chats/5/roles/architect`, body: undefined }]);

  mockApi({
    [`DELETE ${P}/chats/5/roles/growth`]: () =>
      new Response(JSON.stringify({ error: "not_found", message: "роли growth нет в чате" }), { status: 404 }),
  });
  await expect(api.removeChatRole(1, 5, "growth")).rejects.toMatchObject({ status: 404, code: "not_found" });
});

test("роль чата не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/chats/5/roles`]: [{ ...role, source: "где-то" }] });
  await expect(api.listChatRoles(1, 5)).rejects.toThrow();
});

test("ответ списка чатов не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/chats`]: [{ ...view, id: "пять" }] });
  await expect(api.listChats(1)).rejects.toThrow();
});

test("ответ хода не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/chats/5/turn`]: { chat_id: 5, state: "думает", run_id: null, queued: 0 } });
  await expect(api.getChatTurn(1, 5)).rejects.toThrow();
});

test("ключи запросов чата зарегистрированы в qk", () => {
  expect(qk.chatList(1)).toEqual(["chats", 1, "list", false]);
  expect(qk.chatList(1, true)).toEqual(["chats", 1, "list", true]);
  expect(qk.chat(1, 5)).toEqual(["chats", 1, "chat", 5]);
  expect(qk.chatMessages(1, 5)).toEqual(["chats", 1, "messages", 5]);
  expect(qk.chatTurn(1, 5)).toEqual(["chats", 1, "turn", 5]);
  expect(qk.chatSettings(1)).toEqual(["chats", 1, "settings"]);
  expect(qk.chatLinks(1, 5)).toEqual(["chats", 1, "links", 5]);
  expect(qk.chatRoles(1, 5)).toEqual(["chats", 1, "roles", 5]);
  expect(qk.chatCritique(1, 5)).toEqual(["chats", 1, "critique", 5]);
});

test("вид карточек не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/chats/5/links`]: { links: [], confirms: [{ key_id: 3, requests: [{ id: 1, tool: "x", args: {}, status: "ждёт", result: "" }] }] } });
  await expect(api.getChatLinks(1, 5)).rejects.toThrow();
});
