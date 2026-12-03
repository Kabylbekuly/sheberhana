import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  CHAT_DEFAULT_TITLE,
  ChatMessagePageSchema,
  ChatMessageSchema,
  ChatSettingsSchema,
  ChatViewSchema,
  CreateProjectSchema,
  ServerEventSchema,
} from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { PHONE_ACTOR } from "../src/api/pair.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent, setAgentArchived } from "../src/db/agents.ts";
import { addChatRole } from "../src/db/chat-roles.ts";
import { getChatTurnRow, setChatSession } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";

// Чат проекта через API (SPR-58-SERVER-CHAT_API): /api/projects/:pid/chats…, chat-settings.

const TOKEN = "t";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  // вход с телефона — как его помечает app.ts (кука пары): актор owner@phone
  app.addHook("onRequest", async (req) => {
    if (req.headers["x-test-actor"] === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
  });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-12-03 10:00").id;
  const pid = mk("demo");
  const otherPid = mk("other");
  const req = async (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown, actor?: "phone") => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const agent = (name: string, role: "lead" | "reviewer" | "worker" = "worker") =>
    insertAgent(db, { name, role, engine: "claude", model: `m-${name}`, allowed_commands: [] });
  const base = `/api/projects/${pid}/chats`;
  const mkChat = async (payload: Record<string, unknown> = {}) => {
    const r = await req("POST", base, payload);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return ChatViewSchema.parse(r.body);
  };
  return { db, app, events, pid, otherPid, req, agent, base, mkChat };
}

const errOf = (body: unknown) => ApiErrorSchema.parse(body);

test("создание: нет основной модели → 409 с причиной; с агентом lead — 201 и chat.changed", async () => {
  const s = setup();
  const r = await s.req("POST", s.base, {});
  assert.equal(r.status, 409);
  assert.equal(errOf(r.body).message, "нет основной модели: задайте её в настройках проекта или заведите агента lead");
  const lead = s.agent("lead-1", "lead");
  const c = await s.mkChat();
  assert.equal(c.title, CHAT_DEFAULT_TITLE);
  assert.equal(c.agent_id, lead.id);
  assert.equal(c.agent_name, "lead-1");
  assert.equal(c.engine, "claude");
  assert.equal(c.model, "m-lead-1");
  assert.equal(c.spent_usd, 0);
  const ev = s.events.filter((e) => e.type === "chat.changed");
  assert.equal(ev.length, 1);
});

test("создание: агент из тела главнее; настройка проекта главнее lead; несуществующий/архивный агент — 400", async () => {
  const s = setup();
  const lead = s.agent("lead-1", "lead");
  const main = s.agent("main");
  const other = s.agent("other");
  assert.equal((await s.req("PUT", `/api/projects/${s.pid}/chat-settings`, { agent_id: main.id })).status, 200);
  assert.equal((await s.mkChat({ title: "  Мой  " })).title, "Мой");
  assert.equal((await s.mkChat()).agent_id, main.id);
  assert.equal((await s.mkChat({ agent_id: other.id })).agent_id, other.id);
  assert.notEqual(lead.id, main.id);
  const bad = await s.req("POST", s.base, { agent_id: 9999 });
  assert.equal(bad.status, 400);
  setAgentArchived(s.db, other.id, "2026-12-03 11:00");
  assert.equal((await s.req("POST", s.base, { agent_id: other.id })).status, 400);
  assert.equal((await s.req("POST", s.base, { title: "" })).status, 400);
});

test("создание в отключённом проекте — 409, в несуществующем — 404", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  const r = await s.req("POST", s.base, {});
  assert.equal(r.status, 409);
  assert.equal(errOf(r.body).error, "conflict");
  assert.equal((await s.req("POST", "/api/projects/9999/chats", {})).status, 404);
});

test("список: последние по активности сверху, архивные только с archived=1, массив — 400", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const a = await s.mkChat({ title: "A" });
  const b = await s.mkChat({ title: "B" });
  s.db.prepare("UPDATE chats SET updated = '2026-12-03 09:00:00' WHERE id = ?").run(b.id);
  s.db.prepare("UPDATE chats SET updated = '2026-12-03 10:00:00' WHERE id = ?").run(a.id);
  const list = (r: { body: unknown }) => ChatViewSchema.array().parse(r.body).map((c) => c.title);
  assert.deepEqual(list(await s.req("GET", s.base)), ["A", "B"]);
  assert.equal((await s.req("PATCH", `${s.base}/${a.id}`, { archived: true })).status, 200);
  assert.deepEqual(list(await s.req("GET", `${s.base}?archived=0`)), ["B"]);
  assert.deepEqual(list(await s.req("GET", `${s.base}?archived=1`)), ["A"]);
  const arr = await s.req("GET", `${s.base}?archived=1&archived=0`);
  assert.equal(arr.status, 400);
  assert.equal(errOf(arr.body).error, "bad_request");
  assert.equal((await s.req("GET", `${s.base}?archived=yes`)).status, 400);
  assert.deepEqual(list(await s.req("GET", `/api/projects/${s.otherPid}/chats`)), []);
});

test("пустой чат: в списке не виден, «Новый чат» открывает его же; после сообщения — виден, следующий новый", async () => {
  const s = setup();
  const lead = s.agent("lead-1", "lead");
  const ids = async () => ChatViewSchema.array().parse((await s.req("GET", s.base)).body).map((c) => c.id);
  const blank = await s.mkChat();
  assert.deepEqual(await ids(), []);
  s.events.length = 0;
  const again = await s.req("POST", s.base, {});
  assert.equal(again.status, 200);
  assert.equal(ChatViewSchema.parse(again.body).id, blank.id);
  assert.equal(s.events.length, 0);
  // с названием или агентом — всегда новый чат
  const named = await s.mkChat({ title: "Своё" });
  assert.notEqual(named.id, blank.id);
  assert.deepEqual(await ids(), [named.id]);
  // основная модель сменилась — пустой чат открывается с новой
  const main = s.agent("main");
  assert.equal((await s.req("PUT", `/api/projects/${s.pid}/chat-settings`, { agent_id: main.id })).status, 200);
  const moved = await s.req("POST", s.base, {});
  assert.equal(moved.status, 200);
  assert.equal(ChatViewSchema.parse(moved.body).id, blank.id);
  assert.equal(ChatViewSchema.parse(moved.body).agent_id, main.id);
  assert.notEqual(lead.id, main.id);
  // системная заметка чат не наполняет; сообщение владельца — наполняет
  assert.equal((await s.req("PATCH", `${s.base}/${blank.id}`, { agent_id: lead.id })).status, 200);
  assert.equal((await ids()).includes(blank.id), false);
  assert.equal((await s.req("POST", `${s.base}/${blank.id}/messages`, { text: "привет" })).status, 201);
  assert.equal((await ids()).includes(blank.id), true);
  const fresh = await s.mkChat();
  assert.notEqual(fresh.id, blank.id);
  // архивный пустой чат не открывается снова
  assert.equal((await s.req("PATCH", `${s.base}/${fresh.id}`, { archived: true })).status, 200);
  assert.notEqual((await s.mkChat()).id, fresh.id);
});

test("чтение: чужой проект и чужой чат — 404, расход считается", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const c = await s.mkChat();
  const got = ChatViewSchema.parse((await s.req("GET", `${s.base}/${c.id}`)).body);
  assert.equal(got.id, c.id);
  const foreign = await s.req("GET", `/api/projects/${s.otherPid}/chats/${c.id}`);
  assert.equal(foreign.status, 404);
  assert.equal(errOf(foreign.body).error, "not_found");
  assert.equal((await s.req("GET", `${s.base}/9999`)).status, 404);
  assert.equal((await s.req("GET", `${s.base}/abc`)).status, 400);
  assert.equal((await s.req("GET", `/api/projects/9999/chats/${c.id}`)).status, 404);
  for (const [m, u] of [
    ["PATCH", `/api/projects/${s.otherPid}/chats/${c.id}`],
    ["GET", `/api/projects/${s.otherPid}/chats/${c.id}/messages`],
    ["POST", `/api/projects/${s.otherPid}/chats/${c.id}/messages`],
  ] as const) {
    assert.equal((await s.req(m, u, m === "GET" ? undefined : { text: "x", title: "x" })).status, 404, `${m} ${u}`);
  }
});

test("PATCH: название и архив, пустое тело — 400, chat.changed", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const c = await s.mkChat();
  s.events.length = 0;
  const r = await s.req("PATCH", `${s.base}/${c.id}`, { title: "Новое имя" });
  assert.equal(ChatViewSchema.parse(r.body).title, "Новое имя");
  const arch = ChatViewSchema.parse((await s.req("PATCH", `${s.base}/${c.id}`, { archived: true })).body);
  assert.equal(arch.archived, true);
  const back = ChatViewSchema.parse((await s.req("PATCH", `${s.base}/${c.id}`, { archived: false })).body);
  assert.equal(back.archived, false);
  assert.equal(s.events.filter((e) => e.type === "chat.changed").length, 3);
  assert.equal(s.events.filter((e) => e.type === "chat.message").length, 0);
  assert.equal((await s.req("PATCH", `${s.base}/${c.id}`, {})).status, 400);
});

test("смена модели: системное сообщение, сброс сессии, событие; архивный агент — 400", async () => {
  const s = setup();
  const lead = s.agent("lead-1", "lead");
  const next = s.agent("next");
  const c = await s.mkChat();
  assert.ok(setChatSession(s.db, c.id, { agent_id: lead.id, session_id: "sess", engine: "claude" }));
  s.events.length = 0;
  const r = await s.req("PATCH", `${s.base}/${c.id}`, { agent_id: next.id });
  assert.equal(r.status, 200);
  assert.equal(ChatViewSchema.parse(r.body).agent_name, "next");
  const row = getChatTurnRow(s.db, c.id);
  assert.equal(row?.engine_session_id, null);
  assert.equal(row?.session_engine, null);
  const page = ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${c.id}/messages`)).body);
  assert.equal(page.items.length, 1);
  const m = page.items[0]!;
  assert.equal(m.author, "system");
  assert.equal(m.kind, "system");
  assert.equal(m.text, "Модель: lead-1 → next. Новая сессия: модель прочитает историю чата файлом");
  assert.equal(s.events.filter((e) => e.type === "chat.message").length, 1);
  // тот же агент — без сообщения и без сброса сессии
  assert.ok(setChatSession(s.db, c.id, { agent_id: next.id, session_id: "s2", engine: "claude" }));
  await s.req("PATCH", `${s.base}/${c.id}`, { agent_id: next.id });
  assert.equal(getChatTurnRow(s.db, c.id)?.engine_session_id, "s2");
  assert.equal(ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${c.id}/messages`)).body).items.length, 1);
  setAgentArchived(s.db, lead.id, "2026-12-03 11:00");
  const bad = await s.req("PATCH", `${s.base}/${c.id}`, { agent_id: lead.id });
  assert.equal(bad.status, 400);
  assert.equal(getChatTurnRow(s.db, c.id)?.agent_id, next.id);
});

test("сообщения: автор owner, название из первой строки, события, архив — 409", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const c = await s.mkChat();
  s.events.length = 0;
  const long = "а".repeat(80);
  const r = await s.req("POST", `${s.base}/${c.id}/messages`, { text: `  ${long}\nвторая строка`, author: "system", kind: "system" });
  assert.equal(r.status, 201);
  const msg = ChatMessageSchema.parse(r.body);
  assert.equal(msg.author, "owner");
  assert.equal(msg.kind, "message");
  assert.equal(msg.chat_id, c.id);
  const titled = ChatViewSchema.parse((await s.req("GET", `${s.base}/${c.id}`)).body);
  assert.equal(titled.title, "а".repeat(60));
  // без папки ходов модуль ходов отвечает системной заметкой «Ход не запущен» — её не считаем
  const types = s.events.filter((e) => !(e.type === "chat.message" && e.message.author === "system")).map((e) => e.type);
  assert.deepEqual(types, ["chat.changed", "chat.message"]);
  // второе сообщение название не меняет
  await s.req("POST", `${s.base}/${c.id}/messages`, { text: "другое" });
  assert.equal(ChatViewSchema.parse((await s.req("GET", `${s.base}/${c.id}`)).body).title, "а".repeat(60));
  // заданное название не затирается
  const named = await s.mkChat({ title: "Своё" });
  await s.req("POST", `${s.base}/${named.id}/messages`, { text: "привет" });
  assert.equal(ChatViewSchema.parse((await s.req("GET", `${s.base}/${named.id}`)).body).title, "Своё");
  assert.equal((await s.req("POST", `${s.base}/${c.id}/messages`, { text: "   " })).status, 400);
  await s.req("PATCH", `${s.base}/${c.id}`, { archived: true });
  const arch = await s.req("POST", `${s.base}/${c.id}/messages`, { text: "ещё" });
  assert.equal(arch.status, 409);
  assert.equal(errOf(arch.body).error, "conflict");
});

test("лента: страницы по limit и before, два чата не видят чужих сообщений, limit сверх максимума — 400", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const a = await s.mkChat({ title: "A" });
  const b = await s.mkChat({ title: "B" });
  for (let i = 1; i <= 5; i++) await s.req("POST", `${s.base}/${a.id}/messages`, { text: `a${i}` });
  await s.req("POST", `${s.base}/${b.id}/messages`, { text: "b1" });
  // без папки ходов на каждое сообщение приходит системная заметка «Ход не запущен» — ленту считаем без них
  s.db.prepare("DELETE FROM chat_messages WHERE author = 'system'").run();
  const p1 = ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${a.id}/messages?limit=2`)).body);
  assert.deepEqual(p1.items.map((m) => m.text), ["a4", "a5"]);
  assert.equal(p1.next_before, p1.items[0]!.id);
  const p2 = ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${a.id}/messages?limit=2&before=${p1.next_before}`)).body);
  assert.deepEqual(p2.items.map((m) => m.text), ["a2", "a3"]);
  const all = ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${a.id}/messages`)).body);
  assert.equal(all.items.length, 5);
  assert.equal(all.next_before, null);
  const onlyB = ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${b.id}/messages`)).body);
  assert.deepEqual(onlyB.items.map((m) => m.text), ["b1"]);
  assert.equal((await s.req("GET", `${s.base}/${a.id}/messages?limit=201`)).status, 400);
  assert.equal((await s.req("GET", `${s.base}/${a.id}/messages?limit=0`)).status, 400);
  assert.equal((await s.req("GET", `${s.base}/${a.id}/messages?before=x`)).status, 400);
  assert.equal((await s.req("GET", `${s.base}/${a.id}/messages?limit=1&limit=2`)).status, 400);
});

test("настройка проекта: GET/PUT, сброс null, несуществующий и архивный агент — 400", async () => {
  const s = setup();
  const url = `/api/projects/${s.pid}/chat-settings`;
  assert.deepEqual(ChatSettingsSchema.parse((await s.req("GET", url)).body), { agent_id: null, main_agent_id: null });
  const lead = s.agent("lead-1", "lead");
  const w = s.agent("w");
  assert.deepEqual(ChatSettingsSchema.parse((await s.req("GET", url)).body), { agent_id: null, main_agent_id: lead.id });
  const put = await s.req("PUT", url, { agent_id: w.id });
  assert.deepEqual(ChatSettingsSchema.parse(put.body), { agent_id: w.id, main_agent_id: w.id });
  assert.equal((await s.req("PUT", url, { agent_id: 9999 })).status, 400);
  assert.equal((await s.req("PUT", url, {})).status, 400);
  setAgentArchived(s.db, w.id, "2026-12-03 11:00");
  assert.equal((await s.req("PUT", url, { agent_id: w.id })).status, 400);
  const reset = await s.req("PUT", url, { agent_id: null });
  assert.deepEqual(ChatSettingsSchema.parse(reset.body), { agent_id: null, main_agent_id: lead.id });
  assert.equal((await s.req("GET", "/api/projects/9999/chat-settings")).status, 404);
  assert.equal((await s.req("PUT", "/api/projects/9999/chat-settings", { agent_id: null })).status, 404);
  // другой проект не видит настройку
  assert.equal(ChatSettingsSchema.parse((await s.req("GET", `/api/projects/${s.otherPid}/chat-settings`)).body).agent_id, null);
});

// ---------- замечания линз этапа 1 (SPR-58-SERVER-CHAT_LENS_FOLLOWUP) ----------

test("телефон: GET чата и списка — без движка и модели агента; с машины — с ними", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const c = await s.mkChat();
  await s.req("POST", `${s.base}/${c.id}/messages`, { text: "привет" });
  const phoneOne = ChatViewSchema.parse((await s.req("GET", `${s.base}/${c.id}`, undefined, "phone")).body);
  assert.equal(phoneOne.engine, null);
  assert.equal(phoneOne.model, null);
  assert.equal(phoneOne.agent_name, "lead-1");
  const phoneList = (await s.req("GET", s.base, undefined, "phone")).body as unknown[];
  assert.equal(phoneList.length, 1);
  const item = ChatViewSchema.parse(phoneList[0]);
  assert.equal(item.engine, null);
  assert.equal(item.model, null);
  const own = ChatViewSchema.parse((await s.req("GET", `${s.base}/${c.id}`)).body);
  assert.equal(own.engine, "claude");
  assert.equal(own.model, "m-lead-1");
  const ownList = ChatViewSchema.parse(((await s.req("GET", s.base)).body as unknown[])[0]);
  assert.equal(ownList.engine, "claude");
  assert.equal(ownList.model, "m-lead-1");
});

test("телефон: ответы POST и PATCH чата — тоже без движка и модели; с машины — с ними", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const other = s.agent("w-2");
  const masked = (r: { status: number; body: unknown }) => {
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body));
    const v = ChatViewSchema.parse(r.body);
    assert.equal(v.engine, null);
    assert.equal(v.model, null);
    return v;
  };
  // «Новый чат»: новый пустой (201), тот же пустой ещё раз, чат с названием и агентом
  const blank = masked(await s.req("POST", s.base, {}, "phone"));
  assert.equal(masked(await s.req("POST", s.base, {}, "phone")).id, blank.id);
  masked(await s.req("POST", s.base, { title: "с телефона", agent_id: other.id }, "phone"));
  // название и смена модели
  masked(await s.req("PATCH", `${s.base}/${blank.id}`, { title: "новое" }, "phone"));
  masked(await s.req("PATCH", `${s.base}/${blank.id}`, { agent_id: other.id }, "phone"));
  const own = ChatViewSchema.parse((await s.req("PATCH", `${s.base}/${blank.id}`, { title: "с машины" })).body);
  assert.equal(own.engine, "claude");
  assert.equal(own.model, "m-w-2");
});

test("смена модели: заметка не записалась — смена агента и сброс сессии откатываются", async () => {
  const s = setup();
  const lead = s.agent("lead-1", "lead");
  const next = s.agent("next");
  const c = await s.mkChat();
  assert.ok(setChatSession(s.db, c.id, { agent_id: lead.id, session_id: "sess", engine: "claude" }));
  s.db.exec(
    "CREATE TRIGGER no_system BEFORE INSERT ON chat_messages WHEN NEW.kind = 'system' BEGIN SELECT RAISE(ABORT, 'нет записи'); END",
  );
  s.events.length = 0;
  const r = await s.req("PATCH", `${s.base}/${c.id}`, { agent_id: next.id });
  assert.equal(r.status, 500);
  const row = getChatTurnRow(s.db, c.id)!;
  assert.equal(row.agent_id, lead.id, "агент чата прежний");
  assert.equal(row.engine_session_id, "sess", "сессия не сброшена");
  assert.equal(s.events.filter((e) => e.type === "chat.changed").length, 0);
  assert.equal(s.db.isTransaction, false);
});

test("сообщение в чат отключённого проекта — 409, сообщение не записано", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const c = await s.mkChat();
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  s.events.length = 0;
  const r = await s.req("POST", `${s.base}/${c.id}/messages`, { text: "ещё" });
  assert.equal(r.status, 409);
  assert.equal(errOf(r.body).error, "conflict");
  assert.match(errOf(r.body).message, /отключён/);
  assert.equal(ChatMessagePageSchema.parse((await s.req("GET", `${s.base}/${c.id}/messages`)).body).items.length, 0);
  assert.equal(s.events.length, 0);
});

test("название из первой строки не рвёт суррогатную пару на границе", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const smile = String.fromCodePoint(0x1f600);
  // 59 букв + эмодзи: срез по 60 единицам UTF-16 разорвал бы пару
  const c = await s.mkChat();
  await s.req("POST", `${s.base}/${c.id}/messages`, { text: `${"б".repeat(59)}${smile}хвост` });
  assert.equal(ChatViewSchema.parse((await s.req("GET", `${s.base}/${c.id}`)).body).title, "б".repeat(59));
  // эмодзи целиком внутри предела — остаётся
  const d = await s.mkChat();
  assert.notEqual(d.id, c.id);
  await s.req("POST", `${s.base}/${d.id}/messages`, { text: `${"б".repeat(58)}${smile}хвост` });
  assert.equal(ChatViewSchema.parse((await s.req("GET", `${s.base}/${d.id}`)).body).title, `${"б".repeat(58)}${smile}`);
});

test("@роль этого чата: role_key — первая названная роль; @роль не из чата и почта — обычное сообщение", async () => {
  const s = setup();
  s.agent("lead-1", "lead");
  const c = await s.mkChat();
  addChatRole(s.db, c.id, "architect");
  addChatRole(s.db, c.id, "security");
  const post = async (text: string) => {
    const r = await s.req("POST", `${s.base}/${c.id}/messages`, { text, role_key: "growth" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return ChatMessageSchema.parse(r.body);
  };
  assert.equal((await post("@архитектор глянь схему")).role_key, "architect");
  // первая названная роль, а не первая добавленная
  assert.equal((await post("@security и @Architect, что скажете")).role_key, "security");
  // роли нет в чате (есть в справочнике) — обычный текст; role_key из тела не принимается
  assert.equal((await post("@growth что скажешь")).role_key, null);
  assert.equal((await post("пиши на a@architect.ru")).role_key, null);
  assert.equal((await post("без упоминаний")).role_key, null);
  // в чате без ролей @ ничего не адресует
  const other = await s.mkChat({ title: "другой" });
  const r = await s.req("POST", `${s.base}/${other.id}/messages`, { text: "@architect глянь" });
  assert.equal(ChatMessageSchema.parse(r.body).role_key, null);
  // событие chat.message несёт то же role_key
  const ev = s.events.filter((e) => e.type === "chat.message" && e.message.author === "owner" && e.chat_id === c.id);
  assert.deepEqual(ev.map((e) => (e.type === "chat.message" ? e.message.role_key : "")), ["architect", "security", null, null, null]);
});
