import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import {
  CHAT_DEFAULT_TITLE,
  CHAT_PAGE_MAX,
  CHAT_REPLY_MAX,
  CHAT_TEXT_MAX,
  CHAT_TITLE_MAX,
  CreateProjectSchema,
} from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent, setAgentArchived } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { DbError } from "../src/db/tx.ts";
import {
  addChatMessage,
  chatHistory,
  chatSpentUsd,
  clearChatSession,
  createChat,
  getChat,
  getChatSettings,
  getChatTurnRow,
  listChatMessages,
  listChats,
  markAnswered,
  pendingOwnerMessages,
  resolveMainAgent,
  setChatSession,
  setChatSettings,
  updateChat,
} from "../src/db/chats.ts";

const P_TIME = "2026-12-03 10:00";
const T0 = "2026-12-03 10:00:00";
const T1 = "2026-12-03 10:01:00";
const T2 = "2026-12-03 10:02:00";
const T3 = "2026-12-03 10:03:00";

function setup(t: { after: (fn: () => void) => void }): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), P_TIME).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), P_TIME).id;
  return { db, pid, pid2 };
}

function addAgent(db: DatabaseSync, name: string, role: "lead" | "worker" | "reviewer" = "worker", archived = false) {
  const a = insertAgent(db, { name, role, engine: "claude", model: "claude-opus-5-5", allowed_commands: [] });
  if (archived) setAgentArchived(db, a.id, T0);
  return a;
}

function addRunWithCost(db: DatabaseSync, pid: number, costUsd?: number): number {
  const run = insertRun(db, {
    project_id: pid,
    task_id: null,
    agent: "chat",
    role: "lead",
    engine: "claude",
    model: "claude-opus-5-5",
    started: T0,
  });
  if (costUsd !== undefined) {
    insertUsage(db, {
      run_id: run.id,
      status: "ok",
      turns: 1,
      input: 100,
      output: 50,
      cache_read: 0,
      cache_write: 0,
      cost_usd: costUsd,
      model: "claude-opus-5-5",
      cost_source: "engine",
    });
  }
  return run.id;
}

function count(db: DatabaseSync, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function isDbError(code: string, match?: RegExp) {
  return (err: unknown): boolean =>
    err instanceof DbError && err.code === code && (match === undefined || match.test(err.message));
}

test("createChat и getChat: умолчания, проверка связей, скрытые поля хода и изоляция проектов", (t) => {
  const { db, pid, pid2 } = setup(t);
  const active = addAgent(db, "lead-opus", "lead");
  const archived = addAgent(db, "old-lead", "lead", true);

  const def = createChat(db, { project_id: pid, time: T0 });
  assert.equal(def.project_id, pid);
  assert.equal(def.title, CHAT_DEFAULT_TITLE);
  assert.equal(def.agent_id, null);
  assert.equal(def.archived, false);
  assert.equal(def.created, T0);
  assert.equal(def.updated, T0);
  // внутренние поля хода не отдаются наружу в ChatSchema
  assert.equal("engine_session_id" in def, false);
  assert.equal("session_engine" in def, false);
  assert.equal("answered_id" in def, false);

  const named = createChat(db, { project_id: pid, title: "  План релиза  ", agent_id: active.id, time: T1 });
  assert.equal(named.title, "План релиза");
  assert.equal(named.agent_id, active.id);
  assert.deepEqual(getChat(db, pid, named.id), named);
  // чужой проект и несуществующий чат — undefined
  assert.equal(getChat(db, pid2, named.id), undefined);
  assert.equal(getChat(db, pid, 99999), undefined);

  // отказы до записи (DbError, не сырое исключение SQLite)
  assert.throws(() => createChat(db, { project_id: 99999, time: T0 }), isDbError("not_found", /проект/));
  assert.throws(() => createChat(db, { project_id: 0, time: T0 }), isDbError("invalid", /project_id/));
  assert.throws(() => createChat(db, { project_id: pid, agent_id: 99999, time: T0 }), isDbError("not_found", /агент/));
  assert.throws(() => createChat(db, { project_id: pid, agent_id: archived.id, time: T0 }), isDbError("invalid", /архив/));
  assert.throws(() => createChat(db, { project_id: pid, agent_id: -1, time: T0 }), isDbError("invalid", /agent_id/));
  assert.throws(() => createChat(db, { project_id: pid, title: "   ", time: T0 }), isDbError("invalid", /название/));
  assert.throws(() => createChat(db, { project_id: pid, title: "а".repeat(CHAT_TITLE_MAX + 1), time: T0 }), isDbError("invalid", /название/));
  assert.throws(() => createChat(db, { project_id: pid, time: "2026-12-03 10:00" }), isDbError("invalid", /время/));
  assert.equal(count(db, "chats"), 2);
});

test("listChats: порядок updated DESC, id DESC при равном времени, фильтр архива и изоляция проектов", (t) => {
  const { db, pid, pid2 } = setup(t);
  const c1 = createChat(db, { project_id: pid, title: "Первый", time: T0 });
  const c2 = createChat(db, { project_id: pid, title: "Второй", time: T0 });
  const c3 = createChat(db, { project_id: pid, title: "Третий", time: T1 });
  createChat(db, { project_id: pid2, title: "Чужой", time: T2 });

  // при равном updated (c1 и c2 — T0) сверху чат с большим id (c2)
  assert.deepEqual(
    listChats(db, pid).map((c) => c.id),
    [c3.id, c2.id, c1.id],
  );

  // новое сообщение в c1 поднимает его выше c3
  addChatMessage(db, { chat_id: c1.id, author: "owner", text: "ап", time: T2 });
  assert.deepEqual(
    listChats(db, pid).map((c) => c.id),
    [c1.id, c3.id, c2.id],
  );

  // архивация убирает чат из обычного списка, но видна с archived: true и archived: "only"
  updateChat(db, pid, c3.id, { archived: true, time: T3 });
  assert.deepEqual(
    listChats(db, pid).map((c) => c.id),
    [c1.id, c2.id],
  );
  assert.deepEqual(
    listChats(db, pid, { archived: false }).map((c) => c.id),
    [c1.id, c2.id],
  );
  assert.deepEqual(
    listChats(db, pid, { archived: true }).map((c) => c.id),
    [c3.id, c1.id, c2.id],
  );
  assert.deepEqual(
    listChats(db, pid, { archived: "only" }).map((c) => c.id),
    [c3.id],
  );
});

test("updateChat: правка, архив, сброс сессии при смене агента и отказ на чужой проект", (t) => {
  const { db, pid, pid2 } = setup(t);
  const a1 = addAgent(db, "a1", "lead");
  const a2 = addAgent(db, "a2", "worker");
  const arch = addAgent(db, "arch", "worker", true);

  const c = createChat(db, { project_id: pid, title: "Старт", agent_id: a1.id, time: T0 });
  assert.equal(setChatSession(db, c.id, { agent_id: a1.id, session_id: "sess-1", engine: "claude" }), true);

  // переименование и повторная установка того же agent_id сессию не сбрасывают
  const renamed = updateChat(db, pid, c.id, { title: "  Новое имя  ", agent_id: a1.id, time: T1 })!;
  assert.equal(renamed.title, "Новое имя");
  assert.equal(renamed.updated, T1);
  assert.equal(getChatTurnRow(db, c.id)!.engine_session_id, "sess-1");
  assert.equal(getChatTurnRow(db, c.id)!.session_engine, "claude");

  // смена agent_id (a1 → a2) сбрасывает engine_session_id и session_engine в той же записи
  const switched = updateChat(db, pid, c.id, { agent_id: a2.id, time: T2 })!;
  assert.equal(switched.agent_id, a2.id);
  const turnAfterSwitch = getChatTurnRow(db, c.id)!;
  assert.equal(turnAfterSwitch.engine_session_id, null);
  assert.equal(turnAfterSwitch.session_engine, null);

  // смена на null (основная модель проекта) и обратно тоже сбрасывает сессию
  assert.equal(setChatSession(db, c.id, { agent_id: a2.id, session_id: "sess-2", engine: "claude" }), true);
  updateChat(db, pid, c.id, { agent_id: null, time: T2 });
  assert.equal(getChatTurnRow(db, c.id)!.engine_session_id, null);
  assert.equal(setChatSession(db, c.id, { agent_id: null, session_id: "sess-null", engine: "claude" }), true);
  updateChat(db, pid, c.id, { agent_id: a1.id, time: T3 });
  assert.equal(getChatTurnRow(db, c.id)!.engine_session_id, null);

  // архивация и разархивация; повторная архивация не перетирает archived_at
  const arc1 = updateChat(db, pid, c.id, { archived: true, time: T1 })!;
  assert.equal(arc1.archived, true);
  updateChat(db, pid, c.id, { archived: true, time: T3 });
  const rawArc = db.prepare("SELECT archived_at FROM chats WHERE id = ?").get(c.id) as { archived_at: string };
  assert.equal(rawArc.archived_at, T1);
  const unarc = updateChat(db, pid, c.id, { archived: false, time: T3 })!;
  assert.equal(unarc.archived, false);

  // чужой проект или несуществующий id — undefined, запись не меняется
  assert.equal(updateChat(db, pid2, c.id, { title: "Взлом", time: T3 }), undefined);
  assert.equal(getChat(db, pid, c.id)!.title, "Новое имя");
  assert.equal(updateChat(db, pid, 99999, { title: "Нет", time: T3 }), undefined);

  // ошибки схемы и связей — DbError
  assert.throws(() => updateChat(db, pid, c.id, { time: T3 }), isDbError("invalid", /правка чата/));
  assert.throws(() => updateChat(db, pid, c.id, { title: "", time: T3 }), isDbError("invalid", /правка чата/));
  assert.throws(() => updateChat(db, pid, c.id, { agent_id: arch.id, time: T3 }), isDbError("invalid", /архив/));
  assert.throws(() => updateChat(db, pid, c.id, { agent_id: 99999, time: T3 }), isDbError("not_found", /агент/));
  assert.throws(() => updateChat(db, pid, c.id, { title: "Ок", time: "bad" }), isDbError("invalid", /время/));
});

test("getChatTurnRow, setChatSession, clearChatSession: защита от гонки смены агента", (t) => {
  const { db, pid } = setup(t);
  const a1 = addAgent(db, "a1", "lead");
  const a2 = addAgent(db, "a2", "worker");
  const c = createChat(db, { project_id: pid, agent_id: a1.id, time: T0 });
  const cNull = createChat(db, { project_id: pid, agent_id: null, time: T0 });

  assert.equal(getChatTurnRow(db, 99999), undefined);
  const init = getChatTurnRow(db, c.id)!;
  assert.equal(init.engine_session_id, null);
  assert.equal(init.session_engine, null);
  assert.equal(init.answered_id, 0);

  // запись при совпадающем agent_id (в том числе null)
  assert.equal(setChatSession(db, c.id, { agent_id: a1.id, session_id: "s-1", engine: "claude" }), true);
  assert.equal(setChatSession(db, cNull.id, { agent_id: null, session_id: "s-null", engine: "claude-api" }), true);
  assert.equal(getChatTurnRow(db, c.id)!.engine_session_id, "s-1");
  assert.equal(getChatTurnRow(db, cNull.id)!.session_engine, "claude-api");

  // во время хода владелец сменил агента — старый ход не может записать свою сессию
  updateChat(db, pid, c.id, { agent_id: a2.id, time: T1 });
  assert.equal(setChatSession(db, c.id, { agent_id: a1.id, session_id: "stale", engine: "claude" }), false);
  assert.equal(getChatTurnRow(db, c.id)!.engine_session_id, null);
  assert.equal(getChatTurnRow(db, c.id)!.session_engine, null);

  // смена null → a1: старый ход с agent_id: null тоже не пишет
  updateChat(db, pid, cNull.id, { agent_id: a1.id, time: T1 });
  assert.equal(setChatSession(db, cNull.id, { agent_id: null, session_id: "stale-null", engine: "claude" }), false);
  assert.equal(getChatTurnRow(db, cNull.id)!.engine_session_id, null);

  // clearChatSession очищает сессию, для несуществующего чата — false
  assert.equal(setChatSession(db, c.id, { agent_id: a2.id, session_id: "s-2", engine: "claude" }), true);
  assert.equal(clearChatSession(db, c.id), true);
  assert.equal(getChatTurnRow(db, c.id)!.engine_session_id, null);
  assert.equal(getChatTurnRow(db, c.id)!.session_engine, null);
  assert.equal(clearChatSession(db, 99999), false);
  assert.equal(setChatSession(db, 99999, { agent_id: null, session_id: "s", engine: "claude" }), false);

  // невалидные поля сессии — DbError
  assert.throws(() => setChatSession(db, c.id, { agent_id: a2.id, session_id: "  ", engine: "claude" }), isDbError("invalid", /session_id/));
  assert.throws(() => setChatSession(db, c.id, { agent_id: a2.id, session_id: "s", engine: "" }), isDbError("invalid", /engine/));
  assert.throws(() => setChatSession(db, c.id, { agent_id: 0, session_id: "s", engine: "claude" }), isDbError("invalid", /agent_id/));
});

test("addChatMessage: запись, обновление updated, run_id своего проекта и отказы DbError", (t) => {
  const { db, pid, pid2 } = setup(t);
  const lead = addAgent(db, "lead", "lead");
  const chat = createChat(db, { project_id: pid, title: "Чат", time: T0 });
  const ownRun = addRunWithCost(db, pid, 0.15);
  const foreignRun = addRunWithCost(db, pid2, 0.25);

  const m1 = addChatMessage(db, { chat_id: chat.id, author: "owner", text: "Привет", time: T1 });
  assert.equal(m1.author, "owner");
  assert.equal(m1.kind, "message");
  assert.equal(m1.role_key, null);
  assert.equal(m1.model, null);
  assert.equal(m1.run_id, null);
  assert.equal(getChat(db, pid, chat.id)!.updated, T1);

  // ответ модели с run_id своего проекта и длиной больше CHAT_TEXT_MAX (но <= CHAT_REPLY_MAX)
  const longReply = "р".repeat(CHAT_TEXT_MAX + 500);
  const m2 = addChatMessage(db, {
    chat_id: chat.id,
    author: `agent:${lead.id}`,
    role_key: "architect",
    model: "claude-opus-5-5",
    kind: "message",
    text: longReply,
    run_id: ownRun,
    time: T2,
  });
  assert.equal(m2.role_key, "architect");
  assert.equal(m2.model, "claude-opus-5-5");
  assert.equal(m2.run_id, ownRun);
  assert.equal(m2.text.length, CHAT_TEXT_MAX + 500);
  assert.equal(getChat(db, pid, chat.id)!.updated, T2);

  // системное сообщение с более ранним временем не откатывает updated чата назад
  const m3 = addChatMessage(db, { chat_id: chat.id, author: "system", kind: "system", text: "инфо", time: T0 });
  assert.equal(m3.kind, "system");
  assert.equal(getChat(db, pid, chat.id)!.updated, T2);

  // отказы: всё через DbError, база не меняется
  const before = count(db, "chat_messages");
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "owner", text: "x".repeat(CHAT_TEXT_MAX + 1), time: T2 }),
    isDbError("invalid", /владельца/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: `agent:${lead.id}`, text: "x".repeat(CHAT_REPLY_MAX + 1), time: T2 }),
    isDbError("invalid", /сообщение чата/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "owner", kind: "review" as never, text: "x", time: T2 }),
    isDbError("invalid", /сообщение чата/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "bot" as never, text: "x", time: T2 }),
    isDbError("invalid", /сообщение чата/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "agent:0" as never, text: "x", time: T2 }),
    isDbError("invalid", /сообщение чата/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "agent:99999", text: "x", time: T2 }),
    isDbError("not_found", /агент/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: 99999, author: "owner", text: "x", time: T2 }),
    isDbError("not_found", /чат/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: `agent:${lead.id}`, text: "x", run_id: foreignRun, time: T2 }),
    isDbError("invalid", /прогон/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: `agent:${lead.id}`, text: "x", run_id: 99999, time: T2 }),
    isDbError("invalid", /прогон/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "owner", text: "x", time: "2026-12-03" }),
    isDbError("invalid", /время/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "owner", text: "x", role_key: "r".repeat(101), time: T2 }),
    isDbError("invalid", /role_key/),
  );
  assert.throws(
    () => addChatMessage(db, { chat_id: chat.id, author: "owner", text: "x", model: "m".repeat(201), time: T2 }),
    isDbError("invalid", /model/),
  );
  assert.equal(count(db, "chat_messages"), before);
});

test("listChatMessages: страницы от старых к новым, next_before и границы", (t) => {
  const { db, pid } = setup(t);
  const c1 = createChat(db, { project_id: pid, time: T0 });
  const c2 = createChat(db, { project_id: pid, time: T0 });
  assert.deepEqual(listChatMessages(db, c1.id), { items: [], next_before: null });

  const ids: number[] = [];
  for (let i = 1; i <= 5; i++) {
    ids.push(addChatMessage(db, { chat_id: c1.id, author: "owner", text: `m${i}`, time: T0 }).id);
  }
  // сообщение другого чата не мешает
  addChatMessage(db, { chat_id: c2.id, author: "owner", text: "other", time: T0 });

  const p1 = listChatMessages(db, c1.id, { limit: 2 });
  assert.deepEqual(p1.items.map((m) => m.id), [ids[3], ids[4]]);
  assert.equal(p1.next_before, ids[3]);

  const p2 = listChatMessages(db, c1.id, { before: p1.next_before!, limit: 2 });
  assert.deepEqual(p2.items.map((m) => m.id), [ids[1], ids[2]]);
  assert.equal(p2.next_before, ids[1]);

  const p3 = listChatMessages(db, c1.id, { before: p2.next_before!, limit: 2 });
  assert.deepEqual(p3.items.map((m) => m.id), [ids[0]]);
  assert.equal(p3.next_before, null);

  // кратная граница (ровно 5 сообщений, limit: 5) — next_before сразу null
  const exact = listChatMessages(db, c1.id, { limit: 5 });
  assert.deepEqual(exact.items.map((m) => m.id), ids);
  assert.equal(exact.next_before, null);

  // limit больше CHAT_PAGE_MAX обрезается сверху, неверный limit/before — DbError
  assert.equal(listChatMessages(db, c1.id, { limit: CHAT_PAGE_MAX + 50 }).items.length, 5);
  assert.throws(() => listChatMessages(db, c1.id, { limit: 0 }), isDbError("invalid", /limit/));
  assert.throws(() => listChatMessages(db, c1.id, { before: 0 }), isDbError("invalid", /before/));
});

test("chatHistory: первые, последние, число пропущенных и граница beforeId", (t) => {
  const { db, pid } = setup(t);
  const c = createChat(db, { project_id: pid, time: T0 });
  assert.deepEqual(chatHistory(db, c.id, { first: 2, last: 3 }), { first: [], last: [], skipped: 0 });

  const ids: number[] = [];
  for (let i = 1; i <= 10; i++) {
    ids.push(addChatMessage(db, { chat_id: c.id, author: "owner", text: `m${i}`, time: T0 }).id);
  }

  // длинный чат: первые 2 + последние 3, пропущено 5
  const h1 = chatHistory(db, c.id, { first: 2, last: 3 });
  assert.deepEqual(h1.first.map((m) => m.id), [ids[0], ids[1]]);
  assert.deepEqual(h1.last.map((m) => m.id), [ids[7], ids[8], ids[9]]);
  assert.equal(h1.skipped, 5);

  // beforeId = ids[7] → всего 7 сообщений (ids[0..6]): первые 2, последние 3, пропущено 2
  const h2 = chatHistory(db, c.id, { beforeId: ids[7], first: 2, last: 3 });
  assert.deepEqual(h2.first.map((m) => m.id), [ids[0], ids[1]]);
  assert.deepEqual(h2.last.map((m) => m.id), [ids[4], ids[5], ids[6]]);
  assert.equal(h2.skipped, 2);

  // короткий срез (total <= first + last): без пропусков и без дублей
  const h3 = chatHistory(db, c.id, { beforeId: ids[4], first: 2, last: 3 });
  assert.deepEqual(h3.first.map((m) => m.id), [ids[0], ids[1]]);
  assert.deepEqual(h3.last.map((m) => m.id), [ids[2], ids[3]]);
  assert.equal(h3.skipped, 0);

  // крайние случаи first = 0 / last = 0
  const onlyLast = chatHistory(db, c.id, { first: 0, last: 2 });
  assert.deepEqual(onlyLast.first, []);
  assert.deepEqual(onlyLast.last.map((m) => m.id), [ids[8], ids[9]]);
  assert.equal(onlyLast.skipped, 8);

  const onlyFirst = chatHistory(db, c.id, { first: 2, last: 0 });
  assert.deepEqual(onlyFirst.first.map((m) => m.id), [ids[0], ids[1]]);
  assert.deepEqual(onlyFirst.last, []);
  assert.equal(onlyFirst.skipped, 8);

  assert.throws(() => chatHistory(db, c.id, { first: -1, last: 2 }), isDbError("invalid", /first/));
  assert.throws(() => chatHistory(db, c.id, { first: 2, last: -1 }), isDbError("invalid", /last/));
  assert.throws(() => chatHistory(db, c.id, { beforeId: 0, first: 2, last: 2 }), isDbError("invalid", /beforeId/));
});

test("pendingOwnerMessages и markAnswered: только owner, только вперёд, чужое сообщение отклоняется", (t) => {
  const { db, pid } = setup(t);
  const lead = addAgent(db, "lead", "lead");
  const c1 = createChat(db, { project_id: pid, time: T0 });
  const c2 = createChat(db, { project_id: pid, time: T0 });

  const o1 = addChatMessage(db, { chat_id: c1.id, author: "owner", text: "раз", time: T0 });
  addChatMessage(db, { chat_id: c1.id, author: `agent:${lead.id}`, text: "ответ", time: T0 });
  addChatMessage(db, { chat_id: c1.id, author: "system", kind: "system", text: "система", time: T0 });
  const o2 = addChatMessage(db, { chat_id: c1.id, author: "owner", text: "два", time: T1 });
  const foreign = addChatMessage(db, { chat_id: c2.id, author: "owner", text: "чужой чат", time: T1 });

  assert.deepEqual(pendingOwnerMessages(db, c1.id).map((m) => m.id), [o1.id, o2.id]);
  assert.deepEqual(pendingOwnerMessages(db, 99999), []);

  // сдвигаем вперёд до o2
  assert.equal(markAnswered(db, c1.id, o2.id), true);
  assert.equal(getChatTurnRow(db, c1.id)!.answered_id, o2.id);
  assert.deepEqual(pendingOwnerMessages(db, c1.id), []);

  // меньший или равный id не уменьшает answered_id
  assert.equal(markAnswered(db, c1.id, o1.id), false);
  assert.equal(markAnswered(db, c1.id, o2.id), false);
  assert.equal(getChatTurnRow(db, c1.id)!.answered_id, o2.id);

  // новое сообщение владельца снова попадает в очередь
  const o3 = addChatMessage(db, { chat_id: c1.id, author: "owner", text: "три", time: T2 });
  assert.deepEqual(pendingOwnerMessages(db, c1.id).map((m) => m.id), [o3.id]);

  // сообщение чужого чата — отказ DbError, answered_id не меняется
  assert.throws(() => markAnswered(db, c1.id, foreign.id), isDbError("invalid", /не из чата/));
  assert.equal(getChatTurnRow(db, c1.id)!.answered_id, o2.id);
  assert.throws(() => markAnswered(db, c1.id, -1), isDbError("invalid", /uptoId/));
  assert.equal(markAnswered(db, 99999, 10), false);
});

test("pendingOwnerMessages пропускает сообщения владельца, адресованные ролям (role_key)", (t) => {
  const { db, pid } = setup(t);
  const c = createChat(db, { project_id: pid, time: T0 });
  const o1 = addChatMessage(db, { chat_id: c.id, author: "owner", text: "обычное", time: T0 });
  addChatMessage(db, { chat_id: c.id, author: "owner", role_key: "architect", text: "@architect глянь", time: T1 });
  const o3 = addChatMessage(db, { chat_id: c.id, author: "owner", text: "снова обычное", time: T2 });
  assert.deepEqual(pendingOwnerMessages(db, c.id).map((m) => m.id), [o1.id, o3.id]);
  // только адресованные — основной модели отвечать нечего
  const c2 = createChat(db, { project_id: pid, time: T0 });
  addChatMessage(db, { chat_id: c2.id, author: "owner", role_key: "growth", text: "@growth", time: T0 });
  assert.deepEqual(pendingOwnerMessages(db, c2.id), []);
});

test("getChatSettings, setChatSettings и resolveMainAgent по трём веткам", (t) => {
  const { db, pid, pid2 } = setup(t);

  // ветка 3: нет настройки и нет активного lead (даже если есть worker и архивный lead) → undefined
  const worker = addAgent(db, "w1", "worker");
  const archivedLead = addAgent(db, "lead-old", "lead", true);
  assert.equal(resolveMainAgent(db, pid), undefined);
  assert.deepEqual(getChatSettings(db, pid), { agent_id: null, main_agent_id: null });

  // ветка 2: настройки нет → первый по id активный агент с role = 'lead'
  const lead1 = addAgent(db, "lead-1", "lead");
  addAgent(db, "lead-2", "lead");
  assert.equal(resolveMainAgent(db, pid)?.id, lead1.id);
  assert.deepEqual(getChatSettings(db, pid), { agent_id: null, main_agent_id: lead1.id });

  // ветка 1: задан агент в настройках (даже worker) → возвращается он, второй проект не задет
  const saved = setChatSettings(db, pid, worker.id);
  assert.deepEqual(saved, { agent_id: worker.id, main_agent_id: worker.id });
  assert.equal(resolveMainAgent(db, pid)?.id, worker.id);
  assert.deepEqual(getChatSettings(db, pid2), { agent_id: null, main_agent_id: lead1.id });

  // если выбранного агента позже отправили в архив — resolveMainAgent откатывается к первому активному lead
  setAgentArchived(db, worker.id, T1);
  assert.equal(resolveMainAgent(db, pid)?.id, lead1.id);
  assert.deepEqual(getChatSettings(db, pid), { agent_id: worker.id, main_agent_id: lead1.id });

  // сброс настройки в null (upsert)
  assert.deepEqual(setChatSettings(db, pid, null), { agent_id: null, main_agent_id: lead1.id });

  // отказы setChatSettings: чужой/несуществующий проект, несуществующий или архивный агент
  assert.throws(() => setChatSettings(db, 99999, lead1.id), isDbError("not_found", /проект/));
  assert.throws(() => setChatSettings(db, pid, 99999), isDbError("not_found", /агент/));
  assert.throws(() => setChatSettings(db, pid, archivedLead.id), isDbError("invalid", /архив/));
  assert.throws(() => setChatSettings(db, pid, 0), isDbError("invalid", /agent_id/));
});

test("chatSpentUsd: сумма по run_id без двойного счёта, точность float и изоляция чатов", (t) => {
  const { db, pid } = setup(t);
  const lead = addAgent(db, "lead", "lead");
  const c1 = createChat(db, { project_id: pid, time: T0 });
  const c2 = createChat(db, { project_id: pid, time: T0 });
  assert.equal(chatSpentUsd(db, c1.id), 0);
  assert.equal(chatSpentUsd(db, 99999), 0);

  const r1 = addRunWithCost(db, pid, 0.1);
  const r2 = addRunWithCost(db, pid, 0.2);
  const rNoUsage = addRunWithCost(db, pid);
  const rOther = addRunWithCost(db, pid, 5.5);

  addChatMessage(db, { chat_id: c1.id, author: "owner", text: "вопрос", time: T0 });
  addChatMessage(db, { chat_id: c1.id, author: `agent:${lead.id}`, text: "ответ 1", run_id: r1, time: T0 });
  // повторный run_id в том же чате не удваивает расход
  addChatMessage(db, { chat_id: c1.id, author: "system", kind: "system", text: "лог", run_id: r1, time: T0 });
  addChatMessage(db, { chat_id: c1.id, author: `agent:${lead.id}`, text: "ответ 2", run_id: r2, time: T1 });
  addChatMessage(db, { chat_id: c1.id, author: `agent:${lead.id}`, text: "без usage", run_id: rNoUsage, time: T1 });
  addChatMessage(db, { chat_id: c2.id, author: `agent:${lead.id}`, text: "чужой чат", run_id: rOther, time: T1 });

  // 0.1 + 0.2 === 0.3 без хвоста 0.30000000000000004
  assert.equal(chatSpentUsd(db, c1.id), 0.3);
  assert.equal(chatSpentUsd(db, c2.id), 5.5);
});
