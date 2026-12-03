import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatViewSchema, CreateProjectSchema, ServerEventSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { addChatMessage, chatsSpentUsd, createChat } from "../src/db/chats.ts";
import { chatStages, insertChatLink } from "../src/db/chat-links.ts";
import { openDb } from "../src/db/index.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { insertTask } from "../src/db/tasks.ts";

// Этап чата, «влито N из M» и полный расход (SPR-65-SERVER-CHAT_STAGE).

const T0 = "2026-12-03 10:00";
const S0 = "2026-12-03 10:00:00";
const TOKEN = "t";

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: `Задача ${id}`,
    sprint: 65,
    area: "SERVER",
    priority: "P1",
    status: "new",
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

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  bus.on((e) => ServerEventSchema.parse(e));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), T0).id;
  const pid = mk("demo");
  const pid2 = mk("other");
  const chat = (projectId = pid) => createChat(db, { project_id: projectId, time: S0 }).id;
  // пустой чат в списке не показывается: нужно сообщение
  const talk = (chatId: number) => addChatMessage(db, { chat_id: chatId, author: "owner", text: "привет", time: S0 });
  const link = (chatId: number, taskId: string) => insertChatLink(db, { chat_id: chatId, kind: "task", status: "linked", task_id: taskId });
  const plan = () => {
    const id = insertPlan(db, { project_id: pid, goal: "Цель. Ещё", engine: "claude", max_turns: 5, created: S0 }).id;
    db.prepare("UPDATE plans SET status = 'ready' WHERE id = ?").run(id);
    return id;
  };
  const get = async (url: string) => {
    const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as unknown;
  };
  return { db, app, pid, pid2, chat, talk, link, plan, get };
}

function run(db: ReturnType<typeof setup>["db"], pid: number, cost: number): number {
  const r = insertRun(db, { project_id: pid, task_id: null, agent: "chat", role: "lead", engine: "claude", model: "m", started: S0 });
  insertUsage(db, { run_id: r.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "m" });
  return r.id;
}

test("чат без связей: discussion, 0 из 0, расход только чата", async (t) => {
  const { db, app, pid, chat, talk, get } = setup();
  t.after(() => app.close());
  const c = chat();
  talk(c);
  const rid = run(db, pid, 0.1);
  addChatMessage(db, { chat_id: c, author: "system", kind: "system", text: "ход", run_id: rid, time: S0 });
  const v = ChatViewSchema.parse(await get(`/api/projects/${pid}/chats/${c}`));
  assert.equal(v.stage, "discussion");
  assert.equal(v.merged, 0);
  assert.equal(v.total, 0);
  assert.equal(v.spent_usd, 0.1);
  assert.equal(v.spent_total_usd, 0.1);
});

test("этапы: tasks (new/draft), work (work, review, hold, done без слияния), done (все влиты)", async (t) => {
  const { db, app, pid, chat, talk, link, get } = setup();
  t.after(() => app.close());
  const cases: Array<[string, Partial<Task>[], string, number]> = [
    ["tasks", [{ status: "new" }, { status: "draft" }], "tasks", 0],
    ["work", [{ status: "new" }, { status: "work" }], "work", 0],
    ["review", [{ status: "review" }], "work", 0],
    ["hold", [{ status: "hold" }], "work", 0],
    ["closed", [{ status: "done" }], "work", 0], // закрыта без слияния
    ["part", [{ status: "done", merged: "abc123" }, { status: "new" }], "tasks", 1],
    ["partwork", [{ status: "done", merged: "abc123" }, { status: "review" }], "work", 1],
    ["all", [{ status: "done", merged: "abc123" }, { status: "done", merged: "parent:EPIC" }], "done", 2],
  ];
  const ids: Array<[number, string, number, number]> = [];
  for (const [name, tasks, stage, merged] of cases) {
    const c = chat();
    talk(c);
    tasks.forEach((extra, i) => {
      const id = `SPR-1-SERVER-${name.toUpperCase()}${i}`;
      insertTask(db, mkTask(pid, id, extra), "");
      link(c, id);
    });
    ids.push([c, stage, merged, tasks.length]);
  }
  const list = (await get(`/api/projects/${pid}/chats`)) as unknown[];
  const byId = new Map(list.map((x) => [ChatViewSchema.parse(x).id, ChatViewSchema.parse(x)]));
  for (const [c, stage, merged, total] of ids) {
    const v = byId.get(c)!;
    assert.equal(v.stage, stage, `чат ${c}`);
    assert.equal(v.merged, merged, `чат ${c}`);
    assert.equal(v.total, total, `чат ${c}`);
  }
});

test("архивные задачи не в счёт, но их расход входит; повторная связь и план не удваивают", async (t) => {
  const { db, app, pid, chat, talk, link, plan, get } = setup();
  t.after(() => app.close());
  const c = chat();
  talk(c);
  const p = plan();
  insertTask(db, mkTask(pid, "SPR-1-SERVER-MERGED", { status: "done", merged: "abc", cost: 0.1, plan_id: p }), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-OLD", { status: "old", cost: 0.2, plan_id: p }), "");
  insertTask(db, mkTask(pid, "SPR-1-SERVER-DIRECT", { status: "done", merged: "def", cost: 0.4 }), "");
  link(c, "SPR-1-SERVER-DIRECT");
  link(c, "SPR-1-SERVER-DIRECT");
  link(c, "SPR-1-SERVER-MERGED"); // эта же задача ещё и в плане
  insertChatLink(db, { chat_id: c, kind: "plan", status: "linked", plan_id: p });
  const rid = run(db, pid, 0.8);
  addChatMessage(db, { chat_id: c, author: "system", kind: "system", text: "ход", run_id: rid, time: S0 });

  const v = ChatViewSchema.parse(await get(`/api/projects/${pid}/chats/${c}`));
  assert.equal(v.stage, "done");
  assert.equal(v.total, 2);
  assert.equal(v.merged, 2);
  assert.equal(v.spent_usd, 0.8);
  // 0.8 + 0.1 + 0.2 + 0.4 — дробные суммы без хвоста float
  assert.equal(v.spent_total_usd, 1.5);
});

test("только архивные задачи — discussion; чужой проект и чужой чат не смешиваются", async (t) => {
  const { db, app, pid, pid2, chat, talk, link, get } = setup();
  t.after(() => app.close());
  const c1 = chat();
  const c2 = chat();
  talk(c1);
  talk(c2);
  insertTask(db, mkTask(pid, "SPR-1-SERVER-ONLYOLD", { status: "old", cost: 0.3 }), "");
  insertTask(db, mkTask(pid2, "SPR-1-SERVER-ONLYOLD", { status: "work", cost: 9 }), "");
  link(c1, "SPR-1-SERVER-ONLYOLD");
  const a = ChatViewSchema.parse(await get(`/api/projects/${pid}/chats/${c1}`));
  assert.deepEqual([a.stage, a.merged, a.total, a.spent_total_usd], ["discussion", 0, 0, 0.3]);
  const b = ChatViewSchema.parse(await get(`/api/projects/${pid}/chats/${c2}`));
  assert.deepEqual([b.stage, b.merged, b.total, b.spent_total_usd], ["discussion", 0, 0, 0]);
  assert.equal(chatStages(db, pid2, [c1]).get(c1)!.total, 0);
});

test("список чатов считает этап пакетно: число запросов не растёт с числом чатов", (t) => {
  const { db, app, pid, chat, link } = setup();
  t.after(() => app.close());
  const ids: number[] = [];
  for (let i = 0; i < 6; i++) {
    const c = chat();
    insertTask(db, mkTask(pid, `SPR-1-SERVER-N${i}`, { status: "work", cost: 0.1 }), "");
    link(c, `SPR-1-SERVER-N${i}`);
    ids.push(c);
  }
  const prepare = db.prepare.bind(db);
  let calls = 0;
  (db as unknown as { prepare: typeof db.prepare }).prepare = (sql: string) => {
    calls += 1;
    return prepare(sql);
  };
  const stages = chatStages(db, pid, ids);
  const spent = chatsSpentUsd(db, ids);
  assert.equal(calls, 2);
  assert.equal(stages.size, 6);
  assert.equal(spent.size, 6);
  assert.deepEqual([...stages.values()].map((s) => s.stage), Array(6).fill("work"));
  assert.deepEqual(chatStages(db, pid, []).size, 0);
});
