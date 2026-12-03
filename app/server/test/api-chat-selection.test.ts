import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ApiErrorSchema, CHAT_TEXT_MAX, ChatLinkSchema, CreateProjectSchema, ServerEventSchema, parseChatCard } from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { NO_DRAFT, NO_PLANNER, failAnsweredDrafts, register, requestText } from "../src/api/chat-selection.ts";
import type { ApiContext } from "../src/api/context.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getChatLink, insertChatLink, listChatLinks, updateChatLink } from "../src/db/chat-links.ts";
import { addChatMessage, createChat, listChatMessages, markAnswered, updateChat } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";

// «Создать задачу» / «Создать план» из выделенных сообщений (SPR-59-SERVER-CHAT_SELECTION): POST …/chats/:id/selection.

const TOKEN = "t";
type T = { after: (fn: () => void | Promise<void>) => void };

/** Движок-заглушка: сразу отвечает текстом, черновика не создаёт. */
function stubAdapter() {
  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "stub",
    // как claude: профиль песочницы хода чата применяет (SPR-58-SERVER-CHAT_PROJECT_ISOLATION), иначе ход чата не идёт
    chatIsolation: true,
    async *run(job) {
      jobs.push(job);
      yield { type: "text", text: "понял" } satisfies EngineEvent;
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "stub-big" };
      yield { type: "end", exit_code: 0 };
    },
  };
  return { adapter, jobs };
}

function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chat-sel-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const stub = stubAdapter();
  // без plansDir: планировщика нет, ход чата не запускается — для task/plan проверок без движка
  const app = buildApp({ db, token: TOKEN, version: "test", bus, engines: { stub: stub.adapter }, afterClose: () => db.close() });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: path.join(root, name), check: "true", review: false }), "2026-12-03 10:00").id;
  const pid = mk("demo");
  const pid2 = mk("other");
  const chat = createChat(db, { project_id: pid }).id;
  const chat2 = createChat(db, { project_id: pid }).id;
  const say = (chatId: number, text: string, author: "owner" | "system" = "owner") => addChatMessage(db, { chat_id: chatId, author, text }).id;
  const req = async (url: string, payload: unknown) => {
    const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${TOKEN}` }, payload: payload as object });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const sel = (payload: unknown, p = pid, c = chat) => req(`/api/projects/${p}/chats/${c}/selection`, payload);
  return { db, bus, app, events, stub, pid, pid2, chat, chat2, say, sel };
}

test("чужие сообщения, чужой проект, неверное тело, архив — отказ без записи", async (t) => {
  const s = setup(t);
  const m1 = s.say(s.chat, "нужен экспорт");
  const other = s.say(s.chat2, "другой чат");

  const foreign = await s.sel({ message_ids: [m1, other], mode: "task" });
  assert.equal(foreign.status, 400);
  assert.match(ApiErrorSchema.parse(foreign.body).message, new RegExp(`№${other}`));
  assert.equal((await s.sel({ message_ids: [999], mode: "plan" })).status, 400);

  assert.equal((await s.sel({ message_ids: [m1], mode: "task" }, s.pid2)).status, 404);
  assert.equal((await s.sel({ message_ids: [m1], mode: "task" }, 999)).status, 404);
  assert.equal((await s.sel({ message_ids: [m1], mode: "task" }, s.pid, 999)).status, 404);
  assert.equal((await s.sel({ message_ids: [m1], mode: "x" })).status, 400);
  assert.equal((await s.sel({ message_ids: [], mode: "task" })).status, 400);
  assert.equal((await s.app.inject({ method: "POST", url: `/api/projects/${s.pid}/chats/x/selection`, headers: { authorization: `Bearer ${TOKEN}` }, payload: {} })).statusCode, 400);

  updateChat(s.db, s.pid, s.chat, { archived: true });
  assert.equal((await s.sel({ message_ids: [m1], mode: "task" })).status, 409);
  updateChat(s.db, s.pid, s.chat, { archived: false });
  updateProject(s.db, s.pid, { archived: true });
  assert.equal((await s.sel({ message_ids: [m1], mode: "task" })).status, 409);

  assert.deepEqual(listChatLinks(s.db, s.chat), []);
  assert.equal(listChatMessages(s.db, s.chat).items.length, 1);
});

test("task: связь drafting и просьба владельца с цитатой отрывка; повтор — та же связь", async (t) => {
  const s = setup(t);
  const m1 = s.say(s.chat, "нужен экспорт");
  const m2 = s.say(s.chat, "в CSV", "system");
  s.events.length = 0;

  const res = await s.sel({ message_ids: [m2, m1, m1], excerpt: "  выгрузка\n```не блок```  ", mode: "task" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const link = ChatLinkSchema.parse(res.body);
  assert.equal(link.status, "drafting");
  assert.equal(link.kind, "task");
  assert.deepEqual([...link.message_ids].sort(), [m1, m2].sort());
  assert.equal(link.excerpt, "выгрузка\n```не блок```");

  // без папки ходов следом идёт системное «Ход не запущен» — просьбу ищем по связи
  const items = listChatMessages(s.db, s.chat).items;
  const request = items.find((m) => m.id === link.request_message_id)!;
  assert.ok(request);
  assert.equal(request.author, "owner");
  assert.equal(request.kind, "message");
  assert.equal(link.request_message_id, request.id);
  assert.match(request.text, new RegExp(`№${m2}, №${m1}|№${m1}, №${m2}`));
  assert.match(request.text, /\n> выгрузка\n> ```не блок```$/);
  // chat.message от владельца — после коммита, связь уже есть
  const msgEv = s.events.find((e) => e.type === "chat.message" && e.message.id === request.id);
  assert.ok(msgEv);
  assert.ok(s.events.some((e) => e.type === "chat.cards" && e.chat_id === s.chat));

  const again = await s.sel({ message_ids: [m1, m2], excerpt: "выгрузка\n```не блок```", mode: "task" });
  assert.equal(again.status, 200);
  assert.equal(ChatLinkSchema.parse(again.body).id, link.id);
  assert.equal(listChatMessages(s.db, s.chat).items.length, items.length);
  assert.equal(listChatLinks(s.db, s.chat).length, 1);

  // другой отрывок — новая связь
  assert.equal((await s.sel({ message_ids: [m1, m2], mode: "task" })).status, 201);
  assert.equal(listChatLinks(s.db, s.chat).length, 2);
});

test("task из сообщения критики роли (kind critique, автор role:<ключ>): связь drafting, в просьбе — текст и подпись роли", async (t) => {
  const s = setup(t);
  const crit = addChatMessage(s.db, {
    chat_id: s.chat,
    author: "role:architect",
    kind: "critique",
    role_key: "architect",
    model: "claude-opus-5-5",
    text: "нужна миграция для индексов",
  }).id;
  const res = await s.sel({ message_ids: [crit], mode: "task" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const link = ChatLinkSchema.parse(res.body);
  assert.equal(link.status, "drafting");
  assert.deepEqual(link.message_ids, [crit]);
  const request = listChatMessages(s.db, s.chat).items.find((m) => m.id === link.request_message_id)!;
  assert.equal(request.author, "owner");
  assert.equal(request.role_key, null, "просьба — основной модели, не роли");
  assert.match(request.text, new RegExp(`> \\[№${crit} · architect · Opus\\]\\n> нужна миграция для индексов$`));
});

test("requestText: без отрывка — цитата сообщений; длинный текст режется до CHAT_TEXT_MAX", () => {
  const plain = requestText([3], "", "[№3 · Владелец]\nнужен экспорт");
  assert.match(plain, /Выделенные сообщения:\n> \[№3 · Владелец\]\n> нужен экспорт$/);
  const long = requestText([1, 2], "а\n".repeat(30_000), "");
  assert.ok(long.length <= CHAT_TEXT_MAX, String(long.length));
  assert.ok(long.endsWith("…"));
  for (const line of long.split("\n").slice(3)) assert.ok(line.startsWith(">"), line);
});

test("plan без планировщика — 409, связь не создаётся", async (t) => {
  const s = setup(t);
  const m1 = s.say(s.chat, "план релиза");
  const res = await s.sel({ message_ids: [m1], mode: "plan" });
  assert.equal(res.status, 409);
  assert.equal(ApiErrorSchema.parse(res.body).message, NO_PLANNER);
  assert.deepEqual(listChatLinks(s.db, s.chat), []);
});

test("просьба запускает ход модели; ход ответил без черновика — связь failed и chat.cards", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chat-sel-turn-")));
  fs.mkdirSync(path.join(root, "repo"));
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const stub = stubAdapter();
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    bus,
    engines: { stub: stub.adapter },
    plansDir: path.join(root, "plans"),
    logsDir: path.join(root, "logs"),
    afterClose: () => db.close(),
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: path.join(root, "repo"), check: "true", review: false }), "2026-12-03 10:00").id;
  insertAgent(db, { name: "главный", role: "lead", engine: "stub", model: "stub-big", allowed_commands: [] });
  const chat = createChat(db, { project_id: pid }).id;
  const m1 = addChatMessage(db, { chat_id: chat, author: "system", text: "сделать экспорт отчёта" }).id;

  const res = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/chats/${chat}/selection`,
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: { message_ids: [m1], mode: "task" },
  });
  assert.equal(res.statusCode, 201, res.body);
  const link = ChatLinkSchema.parse(res.json());

  for (let i = 0; i < 400 && getChatLink(db, link.id)!.status === "drafting"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(stub.jobs.length, 1);
  assert.match(stub.jobs[0]!.prompt, /Создай черновик задачи из сообщений №\d+/);
  assert.match(stub.jobs[0]!.prompt, /> сделать экспорт отчёта/);
  const after = getChatLink(db, link.id)!;
  assert.equal(after.status, "failed");
  assert.equal(after.error, NO_DRAFT);
  assert.ok(events.some((e) => e.type === "chat.cards" && e.chat_id === chat));
});

test("failAnsweredDrafts: только drafting с отвеченной просьбой; связанная задача и неотвеченная просьба не трогаются", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-03 10:00").id;
  const chat = createChat(db, { project_id: pid }).id;
  const chat2 = createChat(db, { project_id: pid }).id;
  insertTask(
    db,
    {
      id: "SPR-1-SERVER-A",
      project_id: pid,
      title: "A",
      sprint: 1,
      area: "SERVER",
      priority: "P1",
      status: "new",
      owner: "",
      branch: "task/SPR-1-SERVER-A",
      scope: [],
      depends_on: [],
      check: "",
      cost: 0,
      tokens: 0,
      returns: 0,
      created: "2026-12-03 10:00",
      updated: "2026-12-03 10:00",
    },
    "",
  );
  const r1 = addChatMessage(db, { chat_id: chat, author: "owner", text: "черновик 1" }).id;
  const r2 = addChatMessage(db, { chat_id: chat, author: "owner", text: "черновик 2" }).id;
  const r3 = addChatMessage(db, { chat_id: chat, author: "owner", text: "черновик 3" }).id;
  const o1 = addChatMessage(db, { chat_id: chat2, author: "owner", text: "другой чат" }).id;
  const answered = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting", request_message_id: r1 });
  const done = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting", request_message_id: r2 });
  updateChatLink(db, done.id, { status: "linked", task_id: "SPR-1-SERVER-A" });
  const pending = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting", request_message_id: r3 });
  const other = insertChatLink(db, { chat_id: chat2, kind: "task", status: "drafting", request_message_id: o1 });
  markAnswered(db, chat, r2);
  markAnswered(db, chat2, o1);

  assert.equal(failAnsweredDrafts(db, bus, chat), 1);
  assert.equal(getChatLink(db, answered.id)!.status, "failed");
  assert.equal(getChatLink(db, done.id)!.status, "linked");
  assert.equal(getChatLink(db, pending.id)!.status, "drafting");
  assert.equal(getChatLink(db, other.id)!.status, "drafting", "чужой чат не трогается");
  assert.deepEqual(events, [{ type: "chat.cards", project_id: pid, chat_id: chat }]);
  // повтор ничего не меняет и не шлёт событий
  assert.equal(failAnsweredDrafts(db, bus, chat), 0);
  assert.equal(events.length, 1);
  // без чата — все чаты
  assert.equal(failAnsweredDrafts(db, bus), 1);
  assert.equal(getChatLink(db, other.id)!.status, "failed");
});

test("failAnsweredDrafts: ошибка записи одной связи не оставляет остальные в drafting, chat.cards — изменённым чатам", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-03 10:00").id;
  const chatA = createChat(db, { project_id: pid }).id;
  const chatB = createChat(db, { project_id: pid }).id;
  const a = addChatMessage(db, { chat_id: chatA, author: "owner", text: "a" }).id;
  const b1 = addChatMessage(db, { chat_id: chatB, author: "owner", text: "b1" }).id;
  const b2 = addChatMessage(db, { chat_id: chatB, author: "owner", text: "b2" }).id;
  const broken = insertChatLink(db, { chat_id: chatA, kind: "task", status: "drafting", request_message_id: a });
  const first = insertChatLink(db, { chat_id: chatB, kind: "task", status: "drafting", request_message_id: b1 });
  const second = insertChatLink(db, { chat_id: chatB, kind: "task", status: "drafting", request_message_id: b2 });
  markAnswered(db, chatA, a);
  markAnswered(db, chatB, b2);
  // первая по порядку связь не пишется
  db.exec(`CREATE TRIGGER t_broken BEFORE UPDATE ON chat_links WHEN OLD.id = ${broken.id} BEGIN SELECT RAISE(ABORT, 'сбой записи'); END`);
  const errors = t.mock.method(console, "error", () => {});

  assert.equal(failAnsweredDrafts(db, bus), 2);
  assert.equal(getChatLink(db, broken.id)!.status, "drafting");
  assert.equal(getChatLink(db, first.id)!.status, "failed");
  assert.equal(getChatLink(db, second.id)!.status, "failed");
  assert.deepEqual(events, [{ type: "chat.cards", project_id: pid, chat_id: chatB }]);
  assert.equal(errors.mock.callCount(), 1);
});

test("register: chat.turn idle закрывает черновик без ответа, running — нет; onClose снимает подписку", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const app = Fastify();
  registerErrorHandler(app);
  register(app, { db, bus } as unknown as ApiContext);
  await app.ready();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-03 10:00").id;
  const chat = createChat(db, { project_id: pid }).id;
  const r = addChatMessage(db, { chat_id: chat, author: "owner", text: "черновик" }).id;
  const link = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting", request_message_id: r });
  markAnswered(db, chat, r);

  bus.emit({ type: "chat.turn", project_id: pid, chat_id: chat, state: "running", run_id: null, queued: 0 });
  assert.equal(getChatLink(db, link.id)!.status, "drafting");
  await app.close();
  bus.emit({ type: "chat.turn", project_id: pid, chat_id: chat, state: "idle", run_id: null, queued: 0 });
  assert.equal(getChatLink(db, link.id)!.status, "drafting", "после закрытия подписки нет");

  const app2 = Fastify();
  registerErrorHandler(app2);
  register(app2, { db, bus } as unknown as ApiContext);
  t.after(() => app2.close());
  // при старте — уже отвеченная просьба закрывается сразу
  assert.equal(getChatLink(db, link.id)!.status, "failed");
});

test("plan: карточка plan в ленте и связь queued; без идущего плана — сразу planning", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const calls: string[] = [];
  let reject: (e: unknown) => void = () => {};
  const planner = {
    startQuickTask: (_pid: number, data: { text: string }) => {
      calls.push(data.text);
      return new Promise<never>((_res, rej) => {
        reject = rej;
      });
    },
  };
  const app = Fastify();
  registerErrorHandler(app);
  register(app, { db, bus, planner } as unknown as ApiContext);
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-03 10:00").id;
  const chat = createChat(db, { project_id: pid }).id;
  const m1 = addChatMessage(db, { chat_id: chat, author: "owner", text: "релиз 1.0" }).id;

  const pending = app.inject({ method: "POST", url: `/api/projects/${pid}/chats/${chat}/selection`, payload: { message_ids: [m1], mode: "plan" } });
  for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, new RegExp(`из чата №${chat} проекта`));
  assert.match(calls[0]!, /релиз 1\.0/);
  const [link] = listChatLinks(db, chat);
  assert.ok(link);
  assert.equal(link.status, "planning");
  const cards = listChatMessages(db, chat).items.filter((m) => m.kind === "card");
  assert.equal(cards.length, 1);
  assert.deepEqual(parseChatCard(cards[0]!.text), { type: "plan", link_id: link.id });
  assert.equal(link.card_message_id, cards[0]!.id);
  assert.ok(events.some((e) => e.type === "chat.message" && e.message.id === cards[0]!.id));

  // запуск упал не conflict-ом — связь failed с текстом, ответ маршрута — эта связь
  reject(new Error("движок недоступен"));
  const res = await pending;
  assert.equal(res.statusCode, 201);
  const out = ChatLinkSchema.parse(res.json());
  assert.equal(out.status, "failed");
  assert.equal(out.error, "движок недоступен");
  await app.close();
});
