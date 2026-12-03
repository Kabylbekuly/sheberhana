import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent, setAgentArchived } from "../src/db/agents.ts";
import { addChatMessage, createChat, getChatTurnRow, pendingOwnerMessages, setChatSession, setChatSettings, updateChat } from "../src/db/chats.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPage } from "../src/db/kb.ts";
import { getRun, getUsage, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { chatSessionKey, runChatTurn, type ChatTurnDeps } from "../src/chats/turn.ts";
import { claudeArgs } from "../src/engines/claude.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

function setup(t: T, opts: { budget?: number } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chat-turn-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(
    db,
    CreateProjectSchema.parse({
      name: "demo",
      path: repo,
      check: "true",
      review: false,
      ...(opts.budget !== undefined ? { default_budget_usd: opts.budget } : {}),
    }),
    "2026-12-03 10:00",
  );
  const lead = insertAgent(db, { name: "главный", role: "lead", engine: "stub", model: "stub-big", allowed_commands: [] });
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, db, pid: project.id, lead, bus, events, dir: path.join(root, "chats") };
}
type S = ReturnType<typeof setup>;

type Snapshot = {
  prompt: string;
  resumeSessionId: string | undefined;
  resumePrompt: string | undefined;
  outDir: string | undefined;
  readOnly: boolean | undefined;
  noShell: boolean | undefined;
  kbDir: string | undefined;
};
type Stream = (job: EngineJob) => AsyncIterable<EngineEvent>;

/** Заглушка движка: снимок каждого job, поток — из очереди `streams` (последний повторяется). */
function stub(streams: Stream[], resume = true, name = "stub"): { adapter: EngineAdapter; jobs: Snapshot[] } {
  const jobs: Snapshot[] = [];
  const adapter: EngineAdapter = {
    name,
    ...(resume ? { resume: true } : {}),
    chatIsolation: true,
    run(job) {
      jobs.push({
        prompt: job.prompt,
        resumeSessionId: job.resumeSessionId,
        resumePrompt: job.resumePrompt,
        outDir: job.outDir,
        readOnly: job.readOnly,
        noShell: job.noShell,
        kbDir: job.kbDir,
      });
      return streams[Math.min(jobs.length - 1, streams.length - 1)]!(job);
    },
  };
  return { adapter, jobs };
}

const usage = (cost: number): EngineEvent => ({
  type: "usage",
  status: "ok",
  turns: 1,
  input: 10,
  output: 20,
  cache_read: 0,
  cache_write: 0,
  cost_usd: cost,
  model: "stub-big",
});

/** Обычный ход: сессия, шаг, текст, расход, конец. */
const reply = (text: string, session?: string, cost = 0.1): Stream =>
  async function* (job) {
    if (session) job.onSession?.(session);
    yield { type: "step", tool: "Read", text: "README.md" };
    yield { type: "text", text };
    yield usage(cost);
    yield { type: "end", exit_code: 0 };
  };

function deps(s: S, adapter: EngineAdapter, engine = "stub"): ChatTurnDeps {
  return { db: s.db, bus: s.bus, engines: { [engine]: adapter }, dir: s.dir };
}

function owner(s: S, chatId: number, text: string) {
  return addChatMessage(s.db, { chat_id: chatId, author: "owner", text });
}

const chatEvents = (s: S, type: string) => s.events.filter((e) => e.type === type) as Array<Extract<ServerEvent, { type: string }> & Record<string, unknown>>;

test("нет новых сообщений владельца, нет чата — ход ничего не делает", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const { adapter, jobs } = stub([reply("x")]);
  const r1 = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  const r2 = await runChatTurn(deps(s, adapter), { chat_id: 9999 });
  assert.equal(r1.status, "idle");
  assert.equal(r2.status, "idle");
  assert.equal(jobs.length, 0);
  assert.equal(s.events.length, 0);
});

test("первый ход — полное задание, ответ в ленте, run_id и usage, сессия сохранена; второй — продолжение только новым текстом", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m1 = owner(s, chat.id, "Что в README?");
  const { adapter, jobs } = stub([reply("Там описание.", "sess-1"), reply("Помню: описание.", "sess-1b")]);

  const r1 = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r1.status, "answered");
  assert.equal(r1.resumed, false);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.resumeSessionId, undefined);
  assert.equal(jobs[0]!.resumePrompt, undefined);
  assert.match(jobs[0]!.prompt, /основная модель чата проекта «demo»/);
  assert.match(jobs[0]!.prompt, /Что в README\?/);
  assert.doesNotMatch(jobs[0]!.prompt, /thread\.md/, "первый ход нового чата — без треда");
  assert.equal(jobs[0]!.outDir, path.join(s.dir, `chat-${chat.id}`));

  const answer = r1.messages[0]!;
  assert.equal(answer.author, `agent:${s.lead.id}`);
  assert.equal(answer.kind, "message");
  assert.equal(answer.model, "stub-big");
  assert.equal(answer.role_key, null);
  assert.equal(answer.text, "Там описание.");
  assert.equal(answer.run_id, r1.run_id);
  const run = getRun(s.db, r1.run_id!)!;
  assert.equal(run.role, "lead");
  assert.equal(run.agent_id, s.lead.id);
  assert.equal(getUsage(s.db, r1.run_id!)!.cost_usd, 0.1);
  const row1 = getChatTurnRow(s.db, chat.id)!;
  assert.equal(row1.engine_session_id, "sess-1");
  assert.equal(row1.session_engine, `stub#${s.lead.id}`);
  assert.equal(jobs[0]!.readOnly, true, "ход чата — только чтение: без записи и доски");
  assert.equal(jobs[0]!.noShell, true, "ход чата — без Bash");
  assert.equal(jobs[0]!.kbDir, undefined, "у проекта нет базы знаний — папки нет");
  assert.equal(row1.answered_id, m1.id);
  assert.equal(chatEvents(s, "chat.message").length, 1);
  assert.equal(chatEvents(s, "chat.changed").length, 1);

  const m2 = owner(s, chat.id, "А подробнее?");
  const r2 = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r2.status, "answered");
  assert.equal(r2.resumed, true);
  assert.equal(jobs[1]!.resumeSessionId, "sess-1");
  assert.match(jobs[1]!.resumePrompt!, /А подробнее\?/);
  assert.doesNotMatch(jobs[1]!.resumePrompt!, /Что в README/);
  assert.doesNotMatch(jobs[1]!.resumePrompt!, /Правила:/);
  // полное задание с тредом передаётся всегда — на случай сбоя продолжения
  assert.match(jobs[1]!.prompt, /thread\.md/);
  const thread = fs.readFileSync(path.join(s.dir, `chat-${chat.id}`, "thread.md"), "utf8");
  assert.match(thread, /Что в README\?/);
  assert.match(thread, /Там описание\./);
  assert.doesNotMatch(thread, /А подробнее/, "новое сообщение — не в треде, а в блоке владельца");
  assert.equal(getChatTurnRow(s.db, chat.id)!.engine_session_id, "sess-1b");
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m2.id);
  assert.notEqual(r2.run_id, r1.run_id);
});

test("после смены агента чата — полное задание с тредом, без продолжения прежней сессии", async (t) => {
  const s = setup(t);
  const other = insertAgent(s.db, { name: "второй", role: "worker", engine: "stub", model: "stub-small", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "привет");
  const { adapter, jobs } = stub([reply("здравствуйте", "sess-1"), reply("я второй", "sess-2")]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  updateChat(s.db, s.pid, chat.id, { agent_id: other.id });
  owner(s, chat.id, "кто ты?");
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(jobs[1]!.resumeSessionId, undefined);
  assert.match(jobs[1]!.prompt, /thread\.md/);
  assert.match(jobs[1]!.prompt, /кто ты\?/);
  assert.equal(r.messages[0]!.author, `agent:${other.id}`);
  assert.equal(r.messages[0]!.model, "stub-small");
  const row = getChatTurnRow(s.db, chat.id)!;
  assert.equal(row.engine_session_id, "sess-2");
});

test("агент сменился во время хода — сессия не записывается", async (t) => {
  const s = setup(t);
  const other = insertAgent(s.db, { name: "второй", role: "worker", engine: "stub", model: "m", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid, agent_id: s.lead.id });
  owner(s, chat.id, "привет");
  const { adapter } = stub([
    async function* (job) {
      updateChat(s.db, s.pid, chat.id, { agent_id: other.id });
      job.onSession?.("sess-late");
      yield { type: "text", text: "ок" };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(getChatTurnRow(s.db, chat.id)!.engine_session_id, null);
});

test("адаптер без resume — тред файлом каждый ход, сессия не хранится", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "раз");
  const { adapter, jobs } = stub([reply("один", "sess-a"), reply("два", "sess-b")], false);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(getChatTurnRow(s.db, chat.id)!.engine_session_id, null);
  owner(s, chat.id, "два?");
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "answered");
  assert.equal(r.resumed, false);
  assert.equal(jobs[1]!.resumeSessionId, undefined);
  assert.match(jobs[1]!.prompt, /thread\.md/);
  const thread = fs.readFileSync(path.join(s.dir, `chat-${chat.id}`, "thread.md"), "utf8");
  assert.match(thread, /раз/);
  assert.match(thread, /один/);
});

test("сессия другого движка не продолжается", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "раз");
  const { adapter, jobs } = stub([reply("один")]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  s.db.prepare("UPDATE chats SET engine_session_id = 'x', session_engine = 'codex' WHERE id = ?").run(chat.id);
  owner(s, chat.id, "два");
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(jobs[1]!.resumeSessionId, undefined);
});

test("дневной потолок проекта исчерпан — ход не запущен, сообщения не отвечены", async (t) => {
  const s = setup(t, { budget: 0.5 });
  const run = insertRun(s.db, { project_id: s.pid, task_id: null, agent: "x", role: "lead", engine: "stub", started: nowSecond() });
  insertUsage(s.db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.75, model: "m" });
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "привет");
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "capped");
  assert.equal(jobs.length, 0);
  assert.equal(r.messages[0]!.kind, "system");
  assert.equal(r.messages[0]!.text, "Дневной потолок проекта: $0.75 из $0.50 — ход не запущен");
  assert.equal(pendingOwnerMessages(s.db, chat.id).length, 1);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, 0);
  const changed = chatEvents(s, "chat.changed");
  assert.equal(changed.length, 1);
  assert.equal((changed[0]!.chat as { id: number }).id, chat.id);
  assert.equal(changed[0]!.project_id, s.pid);
});

test("потолок не превышен — ход идёт", async (t) => {
  const s = setup(t, { budget: 0.5 });
  const run = insertRun(s.db, { project_id: s.pid, task_id: null, agent: "x", role: "lead", engine: "stub", started: nowSecond() });
  insertUsage(s.db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.25, model: "m" });
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "привет");
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "answered");
  assert.equal(jobs.length, 1);
});

test("остановка — «Ход остановлен», сообщения отвечены", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m = owner(s, chat.id, "долго думай");
  const ac = new AbortController();
  const { adapter } = stub([
    async function* (job) {
      yield { type: "text", text: "начинаю" };
      ac.abort();
      assert.equal(job.signal.aborted, true);
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  ]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id, signal: ac.signal });
  assert.equal(r.status, "stopped");
  assert.equal(r.messages[0]!.text, "Ход остановлен");
  assert.equal(r.messages[0]!.author, "system");
  assert.equal(r.messages[0]!.run_id, r.run_id);
  assert.notEqual(r.run_id, null);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m.id);
});

test("сигнал отменён до хода — без запуска, «Ход остановлен»", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "x");
  const ac = new AbortController();
  ac.abort();
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id, signal: ac.signal });
  assert.equal(r.status, "stopped");
  assert.equal(jobs.length, 0);
  assert.equal(r.run_id, null);
});

test("сбой движка — «Модель не ответила: <ошибка>» с run_id", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m = owner(s, chat.id, "x");
  const { adapter } = stub([
    async function* () {
      yield { type: "end", exit_code: 1, error: "движок упал" };
    },
  ]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "failed");
  assert.equal(r.messages[0]!.text, "Модель не ответила: движок упал");
  assert.equal(r.messages[0]!.run_id, r.run_id);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m.id);
});

test("пустой ответ модели — сбой, не пустое сообщение", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "x");
  const { adapter } = stub([
    async function* () {
      yield { type: "text", text: "   " };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "failed");
  assert.equal(r.messages[0]!.text, "Модель не ответила: пустой ответ");
});

test("адаптер бросает — функция не бросает, системное сообщение", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "x");
  const adapter: EngineAdapter = {
    name: "stub",
    chatIsolation: true,
    run() {
      throw new Error("нет бинаря");
    },
  };
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "failed");
  assert.match(r.messages[0]!.text, /^Модель не ответила: .*нет бинаря/);
});

test("нет движка или агент в архиве — системное сообщение и сообщения отвечены", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m1 = owner(s, chat.id, "x");
  const { adapter, jobs } = stub([reply("x")]);
  const r1 = await runChatTurn(deps(s, adapter, "other"), { chat_id: chat.id });
  assert.equal(r1.status, "skipped");
  assert.match(r1.messages[0]!.text, /движок stub .* недоступен/);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m1.id);

  const a = insertAgent(s.db, { name: "старый", role: "worker", engine: "stub", model: "m", allowed_commands: [] });
  const chat2 = createChat(s.db, { project_id: s.pid, agent_id: a.id });
  setAgentArchived(s.db, a.id, "2026-12-03 10:00:00");
  const m2 = owner(s, chat2.id, "y");
  const r2 = await runChatTurn(deps(s, adapter), { chat_id: chat2.id });
  assert.equal(r2.status, "skipped");
  assert.match(r2.messages[0]!.text, /«старый» в архиве/);
  assert.equal(getChatTurnRow(s.db, chat2.id)!.answered_id, m2.id);
  assert.equal(jobs.length, 0);
});

test("сообщение, пришедшее во время хода, остаётся следующему ходу", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m1 = owner(s, chat.id, "первое");
  const { adapter } = stub([
    async function* () {
      owner(s, chat.id, "вдогонку");
      yield { type: "text", text: "ответ на первое" };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m1.id);
  assert.deepEqual(
    pendingOwnerMessages(s.db, chat.id).map((m) => m.text),
    ["вдогонку"],
  );
});

test("события chat.step — без сырых аргументов команд, с текстом модели, в конце step: null", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "x");
  const long = "я".repeat(5000);
  const { adapter } = stub([
    async function* () {
      yield { type: "step", tool: "Bash", text: "curl -H 'Authorization: Bearer SECRET42' https://x" };
      yield { type: "step", tool: "Read", text: "README.md" };
      yield { type: "text", text: long };
      yield { type: "text", text: "итог" };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  const steps = s.events.filter((e): e is Extract<ServerEvent, { type: "chat.step" }> => e.type === "chat.step");
  assert.equal(steps.length, 5);
  assert.ok(steps.every((e) => e.chat_id === chat.id && e.project_id === s.pid && e.run_id === r.run_id));
  assert.doesNotMatch(JSON.stringify(steps), /SECRET42|Authorization/);
  assert.equal(steps[0]!.step!.text, "запускает curl");
  assert.equal(steps[0]!.text, undefined);
  assert.equal(steps[1]!.step!.text, "читает README.md");
  assert.equal(steps[2]!.step!.kind, "think");
  assert.equal(steps[2]!.text!.length, 4000);
  assert.equal(steps[3]!.text, "итог");
  assert.equal(steps[4]!.step, null);
  assert.equal(r.messages[0]!.text, "итог");
});

test("два чата одного проекта не делят сессию и папку", async (t) => {
  const s = setup(t);
  const a = createChat(s.db, { project_id: s.pid });
  const b = createChat(s.db, { project_id: s.pid });
  owner(s, a.id, "в чате А");
  const { adapter, jobs } = stub([reply("А1", "sess-A"), reply("Б1", "sess-B"), reply("А2", "sess-A")]);
  await runChatTurn(deps(s, adapter), { chat_id: a.id });
  owner(s, b.id, "в чате Б");
  await runChatTurn(deps(s, adapter), { chat_id: b.id });
  assert.equal(jobs[1]!.resumeSessionId, undefined);
  assert.notEqual(jobs[1]!.outDir, jobs[0]!.outDir);
  assert.doesNotMatch(jobs[1]!.prompt, /в чате А/);
  owner(s, a.id, "снова А");
  await runChatTurn(deps(s, adapter), { chat_id: a.id });
  assert.equal(jobs[2]!.resumeSessionId, "sess-A");
  assert.equal(getChatTurnRow(s.db, a.id)!.engine_session_id, "sess-A");
  assert.equal(getChatTurnRow(s.db, b.id)!.engine_session_id, "sess-B");
});

test("ответ длиннее CHAT_REPLY_MAX обрезается", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "x");
  const { adapter } = stub([reply("ж".repeat(100_050))]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "answered");
  assert.equal(r.messages[0]!.text.length, 100_000);
});

test("аргументы claude для хода чата — без Bash и доски, и в первом ходе, и в продолжении", async (t) => {
  const s = setup(t);
  const cl = insertAgent(s.db, { name: "клод", role: "lead", engine: "claude", model: "opus", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid, agent_id: cl.id });
  const argv: string[][] = [];
  const adapter: EngineAdapter = {
    name: "claude",
    resume: true,
    chatIsolation: true,
    async *run(job) {
      argv.push(claudeArgs(job));
      job.onSession?.("sess-1");
      yield { type: "text", text: "ответ" };
      yield usage(0.1);
      yield { type: "end", exit_code: 0 };
    },
  };
  owner(s, chat.id, "раз");
  await runChatTurn(deps(s, adapter, "claude"), { chat_id: chat.id });
  owner(s, chat.id, "два");
  const r2 = await runChatTurn(deps(s, adapter, "claude"), { chat_id: chat.id });
  assert.equal(r2.resumed, true);
  assert.ok(argv[1]!.includes("--resume"));
  setChatSession(s.db, chat.id, { agent_id: cl.id, session_id: "-invalid", engine: chatSessionKey(cl) });
  owner(s, chat.id, "три");
  const r3 = await runChatTurn(deps(s, adapter, "claude"), { chat_id: chat.id });
  assert.equal(r3.resumed, false);
  assert.equal(argv.length, 3);
  assert.ok(!argv[2]!.includes("--resume"));
  for (const a of argv) {
    assert.ok(a.indexOf("--disallowedTools") > 0);
    assert.ok(!a.slice(0, a.indexOf("--disallowedTools")).includes("Bash"), "Bash не в --tools/--allowedTools");
    assert.ok(!a.some((x) => x.startsWith("Bash(")), "ни одного правила Bash(...)");
    assert.ok(!a.some((x) => x.includes("git diff")));
    assert.equal(a[a.indexOf("--permission-mode") + 1], "plan");
  }
});

test("руки хода: у движка с mcp и адресом сервиса — --mcp-config текстом (не файлом в папке хода), без Bash и записи; у движка без mcp — нет", async (t) => {
  const s = setup(t);
  const cl = insertAgent(s.db, { name: "клод", role: "lead", engine: "claude", model: "opus", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid, agent_id: cl.id });
  const runs: Array<{ argv: string[]; mcpConfig: string | undefined; files: string[] }> = [];
  const mk = (mcp: boolean): EngineAdapter => ({
    name: "claude",
    resume: true,
    chatIsolation: true,
    ...(mcp ? { mcp: true } : {}),
    async *run(job) {
      const dir = path.join(s.dir, `chat-${chat.id}`);
      runs.push({ argv: claudeArgs(job), mcpConfig: job.mcpConfig, files: fs.readdirSync(dir, { recursive: true }).map(String) });
      yield { type: "text", text: "ответ" };
      yield usage(0.1);
      yield { type: "end", exit_code: 0 };
    },
  });
  const withUrl = (a: EngineAdapter): ChatTurnDeps => ({ ...deps(s, a, "claude"), mcpUrl: () => "http://127.0.0.1:4310/mcp" });
  owner(s, chat.id, "раз");
  await runChatTurn(withUrl(mk(true)), { chat_id: chat.id });
  owner(s, chat.id, "два");
  await runChatTurn(withUrl(mk(false)), { chat_id: chat.id });

  const [hands, plain] = runs;
  // конфигурация — JSON-текстом в аргументе: в папке хода (её модель читает) ключа нет ни во время хода, ни после
  const cfg = hands!.mcpConfig!;
  const key = (JSON.parse(cfg) as { mcpServers: { sheberhana: { headers: { Authorization: string } } } }).mcpServers.sheberhana.headers.Authorization;
  assert.match(key, /^Bearer qjk_[0-9a-f]+$/);
  assert.ok(!hands!.files.includes("mcp.json"), "mcp.json в папке хода нет");
  const dir = path.join(s.dir, `chat-${chat.id}`);
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p, "utf8").includes("qjk_"), `ключа нет в ${f}`);
  }
  const a = hands!.argv;
  assert.equal(a[a.indexOf("--mcp-config") + 1], cfg);
  assert.equal(a[a.indexOf("--permission-mode") + 1], "default");
  const allowed = a.slice(a.indexOf("--tools"), a.indexOf("--disallowedTools"));
  for (const w of ["Edit", "Write", "NotebookEdit", "Bash"]) assert.ok(!allowed.includes(w), w);
  assert.deepEqual(a.slice(a.indexOf("--disallowedTools") + 1), ["Edit", "Write", "NotebookEdit", "Bash"]);

  assert.equal(plain!.mcpConfig, undefined);
  assert.ok(!plain!.argv.includes("--mcp-config"));
  assert.equal(plain!.argv[plain!.argv.indexOf("--permission-mode") + 1], "plan");
});

test("обрезка ответа и текста шага не рвёт суррогатную пару", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "x");
  const smile = String.fromCodePoint(0x1f600);
  // эмодзи на стыке 100 000 / 4 000 единиц UTF-16: срез разорвал бы пару
  const { adapter } = stub([reply(`${"ж".repeat(99_999)}${smile}хвост`), reply("")]);
  const { adapter: stepAdapter } = stub([
    async function* () {
      yield { type: "text", text: `${"ж".repeat(3_999)}${smile}хвост` };
      yield { type: "text", text: "готово" };
      yield usage(0.1);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "answered");
  assert.equal(r.messages[0]!.text, "ж".repeat(99_999));
  owner(s, chat.id, "y");
  s.events.length = 0;
  await runChatTurn(deps(s, stepAdapter), { chat_id: chat.id });
  const texts = chatEvents(s, "chat.step").map((e) => e.text).filter((x): x is string => typeof x === "string");
  assert.equal(texts[0], "ж".repeat(3_999));
  assert.ok(texts.includes("готово"));
});

test("продолжение сессии получает ту же папку базы знаний, что первый ход", async (t) => {
  const s = setup(t);
  insertPage(s.db, {
    project_id: s.pid,
    parent_id: null,
    kind: "requirements",
    title: "Требования",
    body: "Текст",
    position: 0,
    author: KB_OWNER,
    author_kind: "owner",
    created: "2026-12-03 10:00:00",
  });
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "раз");
  const { adapter, jobs } = stub([reply("один", "sess-1"), reply("два", "sess-1")]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  const kb = path.join(s.dir, `chat-${chat.id}`, "kb");
  assert.equal(jobs[0]!.kbDir, kb);
  assert.ok(fs.existsSync(path.join(kb, "INDEX.md")));
  owner(s, chat.id, "два");
  const r2 = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r2.resumed, true);
  assert.equal(jobs[1]!.resumeSessionId, "sess-1");
  assert.equal(jobs[1]!.kbDir, kb, "продолжение — та же папка базы знаний");
  assert.match(jobs[1]!.prompt, new RegExp(kb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("сбой записи сообщения о сбое — сообщения владельца всё равно отвечены", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m = owner(s, chat.id, "x");
  // системное сообщение не пишется: и сбой хода, и запись о нём падают
  s.db.exec(
    "CREATE TRIGGER no_system BEFORE INSERT ON chat_messages WHEN NEW.kind = 'system' BEGIN SELECT RAISE(ABORT, 'нет записи'); END",
  );
  fs.writeFileSync(s.dir, "не папка");
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "failed");
  assert.equal(jobs.length, 0);
  assert.equal(r.messages.length, 0);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m.id);
  assert.equal(pendingOwnerMessages(s.db, chat.id).length, 0);
  assert.equal(chatEvents(s, "chat.changed").length, 1);
});

test("отключённый проект — ход не запускается, системное сообщение, сообщения отвечены", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m = owner(s, chat.id, "x");
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "skipped");
  assert.equal(jobs.length, 0);
  assert.equal(r.messages[0]!.text, "Проект отключён — ход не запущен");
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m.id);
  assert.equal(chatEvents(s, "chat.changed").length, 1);
  // отключённый проект без новых сообщений — тихо
  const again = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(again.status, "idle");
  assert.equal(again.messages.length, 0);
});

test("смена основной модели проекта (agent_id чата null) — прежняя сессия не продолжается", async (t) => {
  const s = setup(t);
  const next = insertAgent(s.db, { name: "новый главный", role: "worker", engine: "stub", model: "stub-new", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "привет");
  const { adapter, jobs } = stub([reply("я главный", "sess-1"), reply("я новый", "sess-2"), reply("снова новый", "sess-2b")]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(getChatTurnRow(s.db, chat.id)!.engine_session_id, "sess-1");
  setChatSettings(s.db, s.pid, next.id);
  owner(s, chat.id, "кто ты?");
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(jobs[1]!.resumeSessionId, undefined, "сессия прежнего агента того же движка не продолжается");
  assert.match(jobs[1]!.prompt, /thread\.md/);
  assert.equal(r.resumed, false);
  assert.equal(r.messages[0]!.author, `agent:${next.id}`);
  assert.equal(getChatTurnRow(s.db, chat.id)!.session_engine, `stub#${next.id}`);
  // тот же агент дальше — продолжение его сессии
  owner(s, chat.id, "ещё");
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(jobs[2]!.resumeSessionId, "sess-2");
});

test("старая запись сессии (только движок, без агента) — полное задание", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  owner(s, chat.id, "раз");
  const { adapter, jobs } = stub([reply("один")]);
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  s.db.prepare("UPDATE chats SET engine_session_id = 'old', session_engine = 'stub' WHERE id = ?").run(chat.id);
  owner(s, chat.id, "два");
  await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(jobs[1]!.resumeSessionId, undefined);
});

test("claude-api: неподходящий id сессии — полное задание, подходящий — продолжение", async (t) => {
  const s = setup(t);
  const ca = insertAgent(s.db, { name: "клод-api", role: "worker", engine: "claude-api", model: "opus", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid, agent_id: ca.id });
  const { adapter, jobs } = stub([reply("один")], true, "claude-api");
  setChatSession(s.db, chat.id, { agent_id: ca.id, session_id: "-invalid", engine: chatSessionKey(ca) });
  owner(s, chat.id, "раз");
  const r1 = await runChatTurn(deps(s, adapter, "claude-api"), { chat_id: chat.id });
  assert.equal(r1.resumed, false);
  assert.equal(jobs[0]!.resumeSessionId, undefined);
  setChatSession(s.db, chat.id, { agent_id: ca.id, session_id: "sess-ok", engine: chatSessionKey(ca) });
  owner(s, chat.id, "два");
  const r2 = await runChatTurn(deps(s, adapter, "claude-api"), { chat_id: chat.id });
  assert.equal(r2.resumed, true);
  assert.equal(jobs[1]!.resumeSessionId, "sess-ok");
});

test("лимит движка в тексте при пустой ошибке — текст лимита; без текста и ошибки — «движок завершился с ошибкой»", async (t) => {
  const s = setup(t);
  const cl = insertAgent(s.db, { name: "клод", role: "worker", engine: "claude", model: "opus", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid, agent_id: cl.id });
  const m1 = owner(s, chat.id, "x");
  const { adapter } = stub(
    [
      async function* () {
        yield { type: "text", text: "You've hit your limit · resets 3pm" };
        yield { type: "end", exit_code: 1 };
      },
      async function* () {
        yield { type: "end", exit_code: 1 };
      },
    ],
    true,
    "claude",
  );
  const r1 = await runChatTurn(deps(s, adapter, "claude"), { chat_id: chat.id });
  assert.equal(r1.status, "failed");
  assert.equal(r1.messages[0]!.text, "Модель не ответила: You've hit your limit · resets 3pm");
  assert.equal(r1.messages[0]!.run_id, r1.run_id);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m1.id);

  const m2 = owner(s, chat.id, "y");
  const r2 = await runChatTurn(deps(s, adapter, "claude"), { chat_id: chat.id });
  assert.equal(r2.status, "failed");
  assert.equal(r2.messages[0]!.text, "Модель не ответила: движок завершился с ошибкой");
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m2.id);
});

test("сбой после взятия сообщений (папка хода не создаётся) — системное сообщение, сообщения отвечены, chat.changed", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const m = owner(s, chat.id, "x");
  // корень папок ходов — файл: mkdir падает до запуска движка
  fs.writeFileSync(s.dir, "не папка");
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runChatTurn(deps(s, adapter), { chat_id: chat.id });
  assert.equal(r.status, "failed");
  assert.equal(jobs.length, 0);
  assert.match(r.messages[0]!.text, /^Модель не ответила: .*(EEXIST|ENOTDIR)/);
  assert.equal(getChatTurnRow(s.db, chat.id)!.answered_id, m.id);
  assert.equal(pendingOwnerMessages(s.db, chat.id).length, 0);
  assert.equal(chatEvents(s, "chat.changed").length, 1);
});
