import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, ChatLinksViewSchema, CreateProjectSchema, PhonePairSchema, ServerEventSchema, parseChatCard } from "@sheberhana/shared";
import { SESSION_COOKIE, readCookie } from "../src/token.ts";
import { createMcpKey, createMcpRequest } from "../src/db/mcp-keys.ts";
import type { ChatMessage, ServerEvent, Task } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { watchChatLinks } from "../src/api/chat-links.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertChatLink } from "../src/db/chat-links.ts";
import { createChat, listChatMessages } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";

// Чат и доска через API (SPR-59-SERVER-CHAT_LINKS): GET …/links, карточка вопроса исполнителя, chat.cards.

const TOKEN = "t";
const T0 = "2026-12-03 10:00";
type T = { after: (fn: () => void | Promise<void>) => void };

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: `Задача ${id}`,
    sprint: 59,
    area: "SERVER",
    priority: "P1",
    status: "work",
    owner: "auto-1",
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
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  const off = bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  t.after(async () => {
    off();
    await app.close();
  });
  const board = createBoard({ db, bus });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), T0).id;
  const pid = mk("demo");
  const pid2 = mk("other");
  const chat = createChat(db, { project_id: pid }).id;
  const chat2 = createChat(db, { project_id: pid }).id;
  const req = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : undefined };
  };
  const cards = (chatId: number): ChatMessage[] => listChatMessages(db, chatId).items.filter((m) => m.kind === "card");
  return { db, bus, events, app, board, pid, pid2, chat, chat2, req, cards };
}

test("GET …/links: вид проходит схему; чужой проект, чужой чат, неверный id — 404/400", async (t) => {
  const s = setup(t);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "");
  insertChatLink(s.db, { chat_id: s.chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-A" });

  const ok = await s.req("GET", `/api/projects/${s.pid}/chats/${s.chat}/links`);
  assert.equal(ok.status, 200);
  const view = ChatLinksViewSchema.parse(ok.body);
  assert.equal(view.links.length, 1);
  assert.equal(view.links[0]!.task?.id, "SPR-1-SERVER-A");
  assert.deepEqual(view.confirms, []);

  const empty = await s.req("GET", `/api/projects/${s.pid}/chats/${s.chat2}/links`);
  assert.deepEqual(empty.body, { links: [], confirms: [] });

  const foreign = await s.req("GET", `/api/projects/${s.pid2}/chats/${s.chat}/links`);
  assert.equal(foreign.status, 404);
  ApiErrorSchema.parse(foreign.body);
  assert.equal((await s.req("GET", `/api/projects/999/chats/${s.chat}/links`)).status, 404);
  assert.equal((await s.req("GET", `/api/projects/${s.pid}/chats/999/links`)).status, 404);
  assert.equal((await s.req("GET", `/api/projects/${s.pid}/chats/abc/links`)).status, 400);
});

test("sheber ask по связанной задаче (прямо, через план, через родителя) — ровно одна карточка question в чате", async (t) => {
  const s = setup(t);
  const planId = insertPlan(s.db, { project_id: s.pid, goal: "цель", engine: "claude", max_turns: 5, created: "2026-12-03 10:00:00" }).id;
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-DIRECT"), "");
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-IN_PLAN", { plan_id: planId }), "");
  insertTask(s.db, mkTask(s.pid, "SPR-1-EPIC-PARENT", { status: "new", owner: "" }), "");
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-CHILD", { parent_id: "SPR-1-EPIC-PARENT" }), "");
  insertChatLink(s.db, { chat_id: s.chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-DIRECT" });
  insertChatLink(s.db, { chat_id: s.chat, kind: "plan", status: "linked", plan_id: planId });
  insertChatLink(s.db, { chat_id: s.chat2, kind: "task", status: "linked", task_id: "SPR-1-EPIC-PARENT" });

  s.board.ask(s.pid, "SPR-1-SERVER-DIRECT", { question: "Какой путь?", options: ["первый", "второй"] });
  s.board.ask(s.pid, "SPR-1-SERVER-IN_PLAN", { question: "Можно?", options: [] });
  s.board.ask(s.pid, "SPR-1-SERVER-CHILD", { question: "Родитель?", options: ["да"] });

  const inChat = s.cards(s.chat).map((m) => parseChatCard(m.text));
  assert.deepEqual(inChat.map((c) => c?.type === "question" && c.task_id), ["SPR-1-SERVER-DIRECT", "SPR-1-SERVER-IN_PLAN"]);
  const inChat2 = s.cards(s.chat2).map((m) => parseChatCard(m.text));
  assert.deepEqual(inChat2.map((c) => c?.type === "question" && c.task_id), ["SPR-1-SERVER-CHILD"]);
  for (const m of [...s.cards(s.chat), ...s.cards(s.chat2)]) assert.equal(m.author, "system");

  // карточка ссылается на событие паузы из журнала задачи
  const holdEvent = s.events.find((e) => e.type === "task.event" && e.task_id === "SPR-1-SERVER-DIRECT" && e.event.kind === "hold");
  assert.ok(holdEvent && holdEvent.type === "task.event");
  assert.equal((inChat[0] as { event_id: number }).event_id, holdEvent.event.id);
  // карточка пришла событием chat.message, и состояние карточек — chat.cards
  assert.ok(s.events.some((e) => e.type === "chat.message" && e.chat_id === s.chat && e.message.kind === "card"));
  assert.ok(s.events.some((e) => e.type === "chat.cards" && e.chat_id === s.chat));

  // вид отдаёт вопрос у задачи и у задачи плана
  const view = ChatLinksViewSchema.parse((await s.req("GET", `/api/projects/${s.pid}/chats/${s.chat}/links`)).body);
  assert.deepEqual(view.links[0]!.task?.question, { question: "Какой путь?", options: ["первый", "второй"] });
  assert.deepEqual(view.links[1]!.plan?.tasks[0]?.question, { question: "Можно?", options: [] });
});

test("повтор того же события — без второй карточки; новый вопрос — новая карточка", (t) => {
  const s = setup(t);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "");
  insertChatLink(s.db, { chat_id: s.chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-A" });
  s.board.ask(s.pid, "SPR-1-SERVER-A", { question: "Первый?", options: [] });
  const ev = s.events.find((e) => e.type === "task.event" && e.event.kind === "hold");
  assert.ok(ev);
  s.bus.emit(ev);
  s.bus.emit(ev);
  assert.equal(s.cards(s.chat).length, 1);

  s.board.ask(s.pid, "SPR-1-SERVER-A", { question: "Второй?", options: [] });
  assert.equal(s.cards(s.chat).length, 2);
});

test("несвязанная задача, пауза без вопроса и задача другого проекта — ни одной карточки", (t) => {
  const s = setup(t);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-LINKED"), "");
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-LONELY"), "");
  insertTask(s.db, mkTask(s.pid2, "SPR-1-SERVER-LINKED"), "");
  insertChatLink(s.db, { chat_id: s.chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-LINKED" });

  s.board.ask(s.pid, "SPR-1-SERVER-LONELY", { question: "Кто я?", options: [] });
  s.board.ask(s.pid2, "SPR-1-SERVER-LINKED", { question: "Чужой?", options: [] });
  s.board.hold(s.pid, "SPR-1-SERVER-LINKED", "просто пауза");
  assert.equal(s.cards(s.chat).length, 0);
  assert.equal(s.cards(s.chat2).length, 0);
});

test("изменение связанной задачи — chat.cards её чата; ответ владельца прежним маршрутом снимает вопрос", async (t) => {
  const s = setup(t);
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-A"), "");
  insertTask(s.db, mkTask(s.pid, "SPR-1-SERVER-B"), "");
  insertChatLink(s.db, { chat_id: s.chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-A" });
  s.board.ask(s.pid, "SPR-1-SERVER-A", { question: "Какой?", options: ["первый", "второй"] });
  s.events.length = 0;

  const res = await s.req("POST", `/api/projects/${s.pid}/tasks/SPR-1-SERVER-A/answer`, { option: 2 });
  assert.equal(res.status, 200);
  assert.deepEqual(
    s.events.filter((e) => e.type === "chat.cards"),
    [{ type: "chat.cards", project_id: s.pid, chat_id: s.chat }],
  );
  const view = ChatLinksViewSchema.parse((await s.req("GET", `/api/projects/${s.pid}/chats/${s.chat}/links`)).body);
  assert.equal(view.links[0]!.task?.question, undefined);
  assert.equal(view.links[0]!.task?.status, "new");

  s.events.length = 0;
  s.board.note(s.pid, "SPR-1-SERVER-B", "auto-1", "без связи");
  s.board.hold(s.pid, "SPR-1-SERVER-B", "пауза");
  assert.equal(s.events.filter((e) => e.type === "chat.cards").length, 0);
});

test("watchChatLinks: отписка снимает обработчик", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const chat = createChat(db, { project_id: pid }).id;
  insertTask(db, mkTask(pid, "SPR-1-SERVER-A"), "");
  insertChatLink(db, { chat_id: chat, kind: "task", status: "linked", task_id: "SPR-1-SERVER-A" });
  const changed: ServerEvent = { type: "task.changed", project_id: pid, task: mkTask(pid, "SPR-1-SERVER-A") };

  const off = watchChatLinks(db, bus);
  bus.emit(changed);
  assert.equal(events.filter((e) => e.type === "chat.cards").length, 1);
  off();
  bus.emit(changed);
  assert.equal(events.filter((e) => e.type === "chat.cards").length, 1);
});

test("GET …/links: args и result запросов подтверждения видит только владелец; с телефона (кука пары) они урезаны", async (t) => {
  const token = "k".repeat(32);
  const auth = { authorization: `Bearer ${token}` };
  const db = openDb(":memory:");
  const app = buildApp({ db, token, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  t.after(async () => {
    await app.close();
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const chat = createChat(db, { project_id: pid }).id;
  const { key: _secret, ...key } = createMcpKey(db, { name: "чат", level: "write", mode: "ask" });
  db.prepare("UPDATE mcp_keys SET project_id = ?, chat_id = ? WHERE id = ?").run(pid, chat, key.id);
  const r = createMcpRequest(db, { key, tool: "update_task", args: { id: "SPR-1-SERVER-A", check: "rm -rf ~/секрет" } });
  db.prepare("UPDATE mcp_requests SET status = 'approved', result = 'вывод машины' WHERE id = ?").run(r.id);
  const url = `/api/projects/${pid}/chats/${chat}/links`;

  const owner = ChatLinksViewSchema.parse((await app.inject({ url, headers: auth })).json());
  assert.deepEqual(owner.confirms[0]!.requests[0]!.args, { id: "SPR-1-SERVER-A", check: "rm -rf ~/секрет" });
  assert.equal(owner.confirms[0]!.requests[0]!.result, "вывод машины");

  const pair = PhonePairSchema.parse((await app.inject({ method: "POST", url: "/api/pair", headers: auth })).json());
  const host = "mac.tail1234.ts.net";
  const opened = await app.inject({ url: `/pair/${pair.code}`, headers: { host, "user-agent": "iPhone Safari" } });
  const raw = opened.headers["set-cookie"];
  const session = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
  assert.ok(session, "нет куки сессии");
  const res = await app.inject({ url, headers: { host, origin: `https://${host}`, cookie: `${SESSION_COOKIE}=${session}` } });
  assert.equal(res.statusCode, 200);
  const phone = ChatLinksViewSchema.parse(res.json());
  assert.equal(phone.confirms.length, 1);
  assert.deepEqual(phone.confirms[0]!.requests, [{ id: r.id, tool: "update_task", args: {}, status: "approved", result: "" }]);
  assert.ok(!res.body.includes("секрет") && !res.body.includes("вывод машины"));
});
