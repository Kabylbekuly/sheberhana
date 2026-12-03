import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import type { EngineEvent, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPage } from "../src/db/kb.ts";
import { addChatMessage, createChat, getChatTurnRow } from "../src/db/chats.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runChatTurn } from "../src/chats/turn.ts";
import { BOARD_BLOCK_TITLE } from "../src/chats/prompt.ts";

// SPR-58: ход чата видит только свой проект — сводка доски по project_id чата и профиль песочницы чата в задании.

const T0 = "2026-12-03 10:00";

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: `Задача ${id}`,
    sprint: 1,
    area: "SERVER",
    priority: "P2",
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

function setup(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chat-iso-")));
  const own = path.join(root, "own");
  const other = path.join(root, "other");
  fs.mkdirSync(own);
  fs.mkdirSync(other);
  const db = openDb(":memory:");
  const p1 = insertProject(db, CreateProjectSchema.parse({ name: "свой", path: own, check: "true", review: false }), T0);
  const p2 = insertProject(db, CreateProjectSchema.parse({ name: "Мой ауыл", path: other, check: "true", review: false }), T0);
  // задачи своего проекта: открытые всех статусов и закрытая; у чужого — открытая и на паузе
  insertTask(db, mkTask(p1.id, "SPR-1-SERVER-OPEN", { status: "work", priority: "P1", title: "Своя в работе" }), "");
  insertTask(db, mkTask(p1.id, "SPR-1-SERVER-HOLD", { status: "hold", hold_reason: "ждёт ответа\nвладельца" }), "");
  insertTask(db, mkTask(p1.id, "SPR-1-SERVER-REV", { status: "review" }), "");
  insertTask(db, mkTask(p1.id, "SPR-1-SERVER-DRAFT", { status: "draft", title: "Свой черновик" }), "");
  insertTask(db, mkTask(p1.id, "SPR-1-SERVER-DONE", { status: "done", title: "Своя закрытая" }), "");
  insertTask(db, mkTask(p2.id, "SPR-1-SERVER-ALIEN", { status: "work", title: "Чужая задача" }), "");
  insertTask(db, mkTask(p2.id, "SPR-1-SERVER-ALIENH", { status: "hold", hold_reason: "чужая причина" }), "");
  insertAgent(db, { name: "главный", role: "lead", engine: "stub", model: "m", allowed_commands: [] });
  const bus = new EventBus();
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, own, other, db, p1: p1.id, p2: p2.id, bus, dir: path.join(root, "chats") };
}

function stub(): { adapter: EngineAdapter; jobs: EngineJob[] } {
  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "stub",
    resume: true,
    chatIsolation: true,
    async *run(job): AsyncIterable<EngineEvent> {
      jobs.push(job);
      job.onSession?.(`sess-${jobs.length}`);
      yield { type: "text", text: "ответ" };
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
  return { adapter, jobs };
}

test("сводка доски в задании и продолжении — только открытые задачи проекта чата", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.p1 });
  const { adapter, jobs } = stub();
  const deps = { db: s.db, bus: s.bus, engines: { stub: adapter }, dir: s.dir };
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "что на доске?" });
  assert.equal((await runChatTurn(deps, { chat_id: chat.id })).status, "answered");
  // задача появилась между ходами — продолжение несёт свежую сводку
  insertTask(s.db, mkTask(s.p1, "SPR-1-SERVER-NEW", { title: "Новая между ходами" }), "");
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "а теперь?" });
  const r2 = await runChatTurn(deps, { chat_id: chat.id });
  assert.equal(r2.resumed, true);
  const full = jobs[0]!.prompt;
  const resume = jobs[1]!.resumePrompt!;
  for (const text of [full, resume]) {
    assert.ok(text.includes(`${BOARD_BLOCK_TITLE}\n`), text);
    assert.match(text, /- SPR-1-SERVER-OPEN · work · P1 · Своя в работе\n/);
    // перевод строки в причине паузы не рвёт строку сводки
    assert.match(text, /- SPR-1-SERVER-HOLD · hold · P2 · Задача SPR-1-SERVER-HOLD — пауза: ждёт ответа владельца\n/);
    assert.match(text, /- SPR-1-SERVER-REV · review · /);
    assert.match(text, /- SPR-1-SERVER-DRAFT · draft · P2 · Свой черновик\n/);
    assert.doesNotMatch(text, /SPR-1-SERVER-DONE|Своя закрытая/);
    assert.doesNotMatch(text, /ALIEN|Чужая задача|чужая причина|Мой ауыл/);
    // сводка до сообщения владельца: блок владельца остаётся последним
    assert.ok(text.indexOf(BOARD_BLOCK_TITLE) < text.indexOf("## Сообщение владельца"));
  }
  assert.match(full, /Открытые задачи \(4\)/);
  assert.match(resume, /Открытые задачи \(5\)/);
  assert.match(resume, /SPR-1-SERVER-NEW · new · P2 · Новая между ходами/);
  assert.match(full, /Файлы сервиса\s+sheberhana \(его база, логи, другие чаты\) и папки других проектов тебе недоступны/);
});

test("чат другого проекта видит только свои задачи", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.p2 });
  const { adapter, jobs } = stub();
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "что на доске?" });
  await runChatTurn({ db: s.db, bus: s.bus, engines: { stub: adapter }, dir: s.dir }, { chat_id: chat.id });
  assert.match(jobs[0]!.prompt, /Открытые задачи \(2\)/);
  assert.match(jobs[0]!.prompt, /SPR-1-SERVER-ALIEN · work/);
  assert.doesNotMatch(jobs[0]!.prompt, /SPR-1-SERVER-OPEN|SPR-1-SERVER-HOLD/);
});

test("ход чата запускает движок с профилем чата: свой проект, другие проекты, папка чата и kbDir", async (t) => {
  const s = setup(t);
  // страница базы знаний своего проекта: ход выгружает её в kbDir, и он открыт профилем
  insertPage(s.db, {
    project_id: s.p1,
    parent_id: null,
    kind: "requirements",
    title: "Требования",
    body: "Текст",
    position: 0,
    author: KB_OWNER,
    author_kind: "owner",
    created: "2026-12-03 10:00:00",
  });
  const chat = createChat(s.db, { project_id: s.p1 });
  const { adapter, jobs } = stub();
  const deps = { db: s.db, bus: s.bus, engines: { stub: adapter }, dir: s.dir };
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "раз" });
  await runChatTurn(deps, { chat_id: chat.id });
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "два" });
  await runChatTurn(deps, { chat_id: chat.id });
  assert.equal(jobs.length, 2);
  const dir = path.join(s.dir, `chat-${chat.id}`);
  const kb = path.join(dir, "kb");
  for (const job of jobs) {
    const iso = job.chatIsolation;
    assert.ok(iso, "поле профиля чата есть и в первом ходе, и в продолжении");
    assert.equal(iso.projectDir, s.own);
    assert.deepEqual(iso.otherProjects, [s.other]);
    // папка чата и kbDir хода — открыты (и в продолжении, где kbDir берётся с прошлого хода)
    assert.equal(job.kbDir, kb);
    assert.deepEqual(iso.allow, [dir, kb]);
    // запрет оболочки и записи остаётся
    assert.equal(job.readOnly, true);
    assert.equal(job.noShell, true);
  }
});

test("сбой продолжения: перезапуск полным заданием тоже идёт с профилем чата", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.p1 });
  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "stub",
    resume: true,
    chatIsolation: true,
    async *run(job) {
      jobs.push(job);
      if (job.resumeSessionId) {
        yield { type: "end", exit_code: 1, error: "No conversation found with session ID" };
        return;
      }
      job.onSession?.("sess-x");
      yield { type: "text", text: "ответ" };
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
  const deps = { db: s.db, bus: s.bus, engines: { stub: adapter }, dir: s.dir };
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "раз" });
  await runChatTurn(deps, { chat_id: chat.id });
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "два" });
  await runChatTurn(deps, { chat_id: chat.id });
  assert.ok(jobs.length >= 3, String(jobs.length));
  assert.ok(jobs[1]!.resumeSessionId);
  assert.equal(jobs.at(-1)!.resumeSessionId, undefined);
  for (const job of jobs) assert.equal(job.chatIsolation?.projectDir, s.own);
});

test("движок без профиля чата (codex, agy) — ход не запускается: системное сообщение, сообщения отвечены", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.p1 });
  const jobs: EngineJob[] = [];
  // как codex и antigravity: chatIsolation и noShell не применяет — поле не объявлено
  const adapter: EngineAdapter = {
    name: "stub",
    resume: true,
    async *run(job) {
      jobs.push(job);
      yield { type: "end", exit_code: 0 };
    },
  };
  const m = addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "что на доске?" });
  const r = await runChatTurn({ db: s.db, bus: s.bus, engines: { stub: adapter }, dir: s.dir }, { chat_id: chat.id });
  assert.equal(r.status, "skipped");
  assert.equal(jobs.length, 0, "движок не запускался");
  assert.match(r.messages[0]!.text, /^Модель не ответила: движок stub агента «главный» не закрывает ходу чата файлы сервиса и других проектов/);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m.id);
  // папка хода не создана: ни треда, ни выгрузки базы знаний
  assert.equal(fs.existsSync(path.join(s.dir, `chat-${chat.id}`)), false);
  // явное false — так же
  const m2 = addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "ещё" });
  const r2 = await runChatTurn({ db: s.db, bus: s.bus, engines: { stub: { ...adapter, chatIsolation: false } }, dir: s.dir }, { chat_id: chat.id });
  assert.equal(r2.status, "skipped");
  assert.equal(jobs.length, 0);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m2.id);
});

test("ход чата без базы знаний: открыта только папка чата — kbDir нет ни в задании, ни в профиле", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.p1 });
  const { adapter, jobs } = stub();
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "раз" });
  await runChatTurn({ db: s.db, bus: s.bus, engines: { stub: adapter }, dir: s.dir }, { chat_id: chat.id });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.kbDir, undefined);
  assert.deepEqual(jobs[0]!.chatIsolation?.allow, [path.join(s.dir, `chat-${chat.id}`)]);
});
