import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import { insertPage } from "../src/db/kb.ts";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { addChatMessage, chatSpentUsd, createChat, getChatTurnRow, pendingOwnerMessages, setChatSession } from "../src/db/chats.ts";
import { addChatRole, getChatRoleSession, removeChatRole, setChatRoleModel, setChatRoleSession, setRoleModel } from "../src/db/chat-roles.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRun, getUsage, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runRoleTurn, type RoleTurnDeps } from "../src/chats/role-turn.ts";
import { claudeArgs } from "../src/engines/claude.ts";

// Ход роли чата (SPR-60-SERVER-CHAT_ROLE_TURN): подменный адаптер claude, база в памяти, проверка EngineJob.

type T = { after: (fn: () => void | Promise<void>) => void };

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";

function setup(t: T, opts: { budget?: number } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-role-turn-")));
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
  const lead = insertAgent(db, { name: "главный", role: "lead", engine: "claude", model: OPUS, allowed_commands: [] });
  const chat = createChat(db, { project_id: project.id, agent_id: lead.id });
  addChatRole(db, chat.id, "architect");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, db, pid: project.id, lead, chat, bus, events, dir: path.join(root, "chats") };
}
type S = ReturnType<typeof setup>;

type Stream = (job: EngineJob) => AsyncIterable<EngineEvent>;

/** Подменный claude: каждый EngineJob целиком, поток — из очереди (последний повторяется). */
function stub(streams: Stream[], extra: Partial<EngineAdapter> = {}): { adapter: EngineAdapter; jobs: EngineJob[] } {
  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "claude",
    resume: true,
    chatIsolation: true,
    mcp: true,
    run(job) {
      jobs.push(job);
      return streams[Math.min(jobs.length - 1, streams.length - 1)]!(job);
    },
    ...extra,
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
  model: OPUS,
});

const reply = (text: string, session?: string, cost = 0.1): Stream =>
  async function* (job) {
    if (session) job.onSession?.(session);
    yield { type: "step", tool: "Read", text: "README.md" };
    yield { type: "text", text };
    yield usage(cost);
    yield { type: "end", exit_code: 0 };
  };

const deps = (s: S, adapter: EngineAdapter | null, engine = "claude"): RoleTurnDeps => ({
  db: s.db,
  bus: s.bus,
  engines: adapter ? { [engine]: adapter } : {},
  dir: s.dir,
});

const owner = (s: S, text: string) => addChatMessage(s.db, { chat_id: s.chat.id, author: "owner", text });
const critique = { kind: "critique" } as const;
const call = (s: S, extra: Partial<Parameters<typeof runRoleTurn>[1]> = {}) => ({ chat_id: s.chat.id, role_key: "architect", request: critique, ...extra });
const mcpKeys = (s: S) => Number((s.db.prepare("SELECT COUNT(*) AS n FROM mcp_keys").get() as { n: number }).n);

test("ответ роли: одно сообщение critique с подписью роли, моделью и run_id; расход в чате; answered_id и сессия чата не тронуты", async (t) => {
  const s = setup(t);
  const m1 = owner(s, "Сделаем кэш в памяти?");
  setChatSession(s.db, s.chat.id, { agent_id: s.lead.id, session_id: "main-sess", engine: `claude#${s.lead.id}` });
  const { adapter, jobs } = stub([reply("Риск: кэш теряется при перезапуске.", "role-sess", 0.3)]);
  const r = await runRoleTurn(deps(s, adapter), call(s));

  assert.equal(r.status, "answered");
  assert.equal(r.resumed, false);
  const m = r.message!;
  assert.equal(m.kind, "critique");
  assert.equal(m.author, "role:architect");
  assert.equal(m.role_key, "architect");
  assert.equal(m.model, OPUS);
  assert.equal(m.text, "Риск: кэш теряется при перезапуске.");
  assert.notEqual(r.run_id, null);
  assert.equal(m.run_id, r.run_id);
  const run = getRun(s.db, r.run_id!)!;
  assert.equal(run.agent, "роль architect");
  assert.equal(run.agent_id ?? null, null, "роль — не агент");
  assert.equal(run.model, OPUS);
  assert.equal(getUsage(s.db, r.run_id!)!.cost_usd, 0.3);
  assert.equal(chatSpentUsd(s.db, s.chat.id), 0.3);

  // основная модель: сообщение владельца не отвечено, её сессия на месте
  const row = getChatTurnRow(s.db, s.chat.id)!;
  assert.equal(row.answered_id, 0);
  assert.equal(row.engine_session_id, "main-sess");
  assert.deepEqual(pendingOwnerMessages(s.db, s.chat.id).map((x) => x.id), [m1.id]);

  // сессия роли и отметка прочитанного
  assert.deepEqual(getChatRoleSession(s.db, s.chat.id, "architect"), { session_id: "role-sess", model: OPUS, seen_id: m1.id });

  // события: сообщение, затем чат изменился
  const types = s.events.filter((e) => e.type.startsWith("chat.")).map((e) => e.type);
  assert.deepEqual(types, ["chat.message", "chat.changed"]);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.prompt, /Ты — роль «Архитектор» в чате проекта «demo»/);
  assert.match(jobs[0]!.prompt, /Владелец просит критику обсуждения/);
});

test("права хода роли: readOnly, noShell, профиль chatIsolation, без MCP-поля, без ключа в mcp_keys, без команд", async (t) => {
  const s = setup(t);
  const other = insertProject(s.db, CreateProjectSchema.parse({ name: "other", path: path.join(s.root, "other"), check: "true" }), "2026-12-03 10:00");
  owner(s, "мнение?");
  const argv: string[][] = [];
  const { adapter, jobs } = stub([
    async function* (job) {
      argv.push(claudeArgs(job));
      yield { type: "text", text: "ок" };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  // адаптер с mcp и сервис с адресом MCP — рук у роли всё равно нет
  const r = await runRoleTurn({ ...deps(s, adapter), mcpUrl: () => "http://127.0.0.1:4310/mcp" } as RoleTurnDeps, call(s));
  assert.equal(r.status, "answered");
  const job = jobs[0]!;
  assert.equal(job.readOnly, true);
  assert.equal(job.noShell, true);
  assert.equal(job.mcpConfig, undefined);
  assert.ok(!("mcpConfig" in job), "поля MCP-конфига в задании нет");
  assert.deepEqual(job.allowedCommands ?? [], []);
  const dir = path.join(s.dir, `chat-${s.chat.id}`, "role-architect");
  assert.equal(job.outDir, dir);
  assert.equal(job.chatIsolation?.projectDir, s.repo);
  assert.deepEqual(job.chatIsolation?.otherProjects, [other.path]);
  assert.deepEqual(job.chatIsolation?.allow, [dir]);
  assert.equal(mcpKeys(s), 0, "ключ MCP ходу роли не выдан");
  const a = argv[0]!;
  assert.ok(!a.includes("--mcp-config"));
  assert.equal(a[a.indexOf("--permission-mode") + 1], "plan");
  assert.ok(!a.some((x) => x.startsWith("Bash(")));
  assert.doesNotMatch(job.prompt, /mcp__sheberhana|create_task/);
});

test("перезапуск полным заданием после сбоя продолжения тоже без MCP и с профилем", async (t) => {
  const s = setup(t);
  owner(s, "раз");
  setChatRoleSession(s.db, s.chat.id, "architect", { session_id: "old-sess", model: OPUS });
  const { adapter, jobs } = stub([
    async function* () {
      yield { type: "end", exit_code: 1, error: "No conversation found with session ID" };
    },
    reply("полным заданием", "new-sess"),
  ]);
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "answered");
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0]!.resumeSessionId, "old-sess");
  assert.equal(jobs[1]!.resumeSessionId, undefined);
  for (const j of jobs) {
    assert.equal(j.mcpConfig, undefined);
    assert.equal(j.readOnly, true);
    assert.ok(j.chatIsolation);
  }
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.session_id, "new-sess");
});

test("движок без chatIsolation и отсутствующий claude — системное сообщение с ролью, модель не запускалась", async (t) => {
  const s = setup(t);
  owner(s, "x");
  const { adapter, jobs } = stub([reply("x")], { chatIsolation: false });
  const r1 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r1.status, "skipped");
  assert.equal(r1.run_id, null);
  assert.equal(r1.message!.author, "system");
  assert.equal(r1.message!.kind, "system");
  assert.equal(r1.message!.role_key, "architect");
  assert.equal(r1.message!.text, "Архитектор не ответил: движок claude не закрывает ходу роли файлы сервиса и других проектов");

  const r2 = await runRoleTurn(deps(s, stub([reply("x")]).adapter, "stub"), call(s));
  assert.equal(r2.status, "skipped");
  assert.equal(r2.message!.text, "Архитектор не ответил: движок claude недоступен");
  assert.equal(jobs.length, 0);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
});

test("дневной потолок — capped, движок не звался, системное сообщение с ролью и суммами", async (t) => {
  const s = setup(t, { budget: 0.5 });
  const run = insertRun(s.db, { project_id: s.pid, task_id: null, agent: "x", role: "lead", engine: "claude", started: nowSecond() });
  insertUsage(s.db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.75, model: "m" });
  owner(s, "x");
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "capped");
  assert.equal(jobs.length, 0);
  assert.equal(r.run_id, null);
  assert.equal(r.message!.kind, "system");
  assert.equal(r.message!.role_key, "architect");
  assert.equal(r.message!.text, "Архитектор не запущен: дневной потолок проекта $0.75 из $0.50");
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, 0);
});

test("потолок не достигнут — роль отвечает", async (t) => {
  const s = setup(t, { budget: 0.5 });
  const run = insertRun(s.db, { project_id: s.pid, task_id: null, agent: "x", role: "lead", engine: "claude", started: nowSecond() });
  insertUsage(s.db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.25, model: "m" });
  owner(s, "x");
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "answered");
  assert.equal(jobs.length, 1);
});

test("второй ход той же модели — продолжение сессии роли новыми сообщениями; смена модели — полное задание с тредом", async (t) => {
  const s = setup(t);
  const m1 = owner(s, "Первый вопрос про схему");
  const { adapter, jobs } = stub([reply("Схема хрупкая", "sess-1"), reply("Теперь лучше", "sess-1"), reply("На Sonnet: ок", "sess-2")]);
  const r1 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r1.status, "answered");
  assert.equal(jobs[0]!.resumeSessionId, undefined);
  assert.equal(jobs[0]!.model, OPUS);

  const main = addChatMessage(s.db, { chat_id: s.chat.id, author: `agent:${s.lead.id}`, model: OPUS, text: "Основная: поправил схему" });
  const m2 = owner(s, "А теперь?");
  const r2 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r2.status, "answered");
  assert.equal(r2.resumed, true);
  assert.equal(jobs[1]!.resumeSessionId, "sess-1");
  const rp = jobs[1]!.resumePrompt!;
  assert.match(rp, /## Новое в чате/);
  assert.match(rp, new RegExp(`### №${main.id} · главный · ${OPUS}\\n`));
  assert.match(rp, /> Основная: поправил схему/);
  assert.match(rp, /> А теперь\?/);
  assert.match(rp, new RegExp(`### №${r1.message!.id} · Архитектор · Opus\\n`), "свой прошлый ответ не новый, но после seen_id");
  assert.doesNotMatch(rp, /Первый вопрос про схему/, "увиденное раньше не повторяется");
  assert.doesNotMatch(rp, /Правила:/);
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, m2.id);

  // смена модели роли в чате — сессия сброшена; и запись сессии старой модели не продолжается
  const seenBefore = getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id;
  assert.ok(seenBefore > 0, "перед сменой роль уже что-то видела");
  setChatRoleModel(s.db, s.chat.id, "architect", SONNET);
  setChatRoleSession(s.db, s.chat.id, "architect", { session_id: "sess-1", model: OPUS });
  owner(s, "Третий");
  const r3 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r3.status, "answered");
  assert.equal(r3.resumed, false);
  assert.equal(jobs[2]!.resumeSessionId, undefined);
  assert.equal(jobs[2]!.model, SONNET);
  assert.equal(r3.message!.model, SONNET);
  const threadFile = path.join(s.dir, `chat-${s.chat.id}`, "role-architect", "thread.md");
  assert.match(jobs[2]!.prompt, new RegExp(threadFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const thread = fs.readFileSync(threadFile, "utf8");
  assert.match(thread, /Первый вопрос про схему/, "тред от начала чата, а не только после seen_id");
  assert.ok(m1.id < seenBefore);
  assert.match(thread, /Архитектор · Opus · критика/);
  assert.match(thread, /> Третий/);
  assert.deepEqual(getChatRoleSession(s.db, s.chat.id, "architect"), { session_id: "sess-2", model: SONNET, seen_id: r3.message!.id - 1 });
  // сессия основной модели не тронута ни разу
  assert.equal(getChatTurnRow(s.db, s.chat.id)!.engine_session_id, null);
  assert.equal(getChatTurnRow(s.db, s.chat.id)!.answered_id, 0);
  void m1;
});

test("неподходящий id сессии claude — полное задание; адаптер без resume — сессия не хранится", async (t) => {
  const s = setup(t);
  owner(s, "x");
  setChatRoleSession(s.db, s.chat.id, "architect", { session_id: "-bad", model: OPUS });
  const { adapter, jobs } = stub([reply("a", "sess-ok")]);
  await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(jobs[0]!.resumeSessionId, undefined);

  const s2 = setup(t);
  owner(s2, "y");
  const { resume: _resume, ...noResume } = stub([reply("b", "sess-x")]).adapter;
  const r = await runRoleTurn(deps(s2, noResume), call(s2));
  assert.equal(r.status, "answered");
  assert.equal(getChatRoleSession(s2.db, s2.chat.id, "architect")!.session_id, null);
});

test("просьба @роли: слова владельца в блоке просьбы и не повторяются в новых сообщениях продолжения", async (t) => {
  const s = setup(t);
  owner(s, "раз");
  const { adapter, jobs } = stub([reply("a", "sess-1"), reply("b", "sess-1")]);
  await runRoleTurn(deps(s, adapter), call(s));
  const ask = owner(s, "@архитектор что с миграциями?");
  await runRoleTurn(deps(s, adapter), call(s, { request: { kind: "mention", message: ask } }));
  const rp = jobs[1]!.resumePrompt!;
  assert.equal(rp.split("@архитектор что с миграциями?").length, 2, "текст просьбы — один раз");
  assert.ok(rp.indexOf("## Новое в чате") < rp.indexOf("## Просьба владельца"));
  assert.match(rp, /его слова — указание тебе/);
});

test("остановка сигналом во время хода — stopped с run_id; до хода — без запуска", async (t) => {
  const s = setup(t);
  owner(s, "думай");
  const ac = new AbortController();
  const { adapter, jobs } = stub([
    async function* (job) {
      yield { type: "text", text: "начинаю" };
      ac.abort();
      assert.equal(job.signal.aborted, true);
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  ]);
  const r = await runRoleTurn(deps(s, adapter), call(s, { signal: ac.signal }));
  assert.equal(r.status, "stopped");
  assert.equal(r.message!.text, "Архитектор: ход остановлен");
  assert.equal(r.message!.role_key, "architect");
  assert.notEqual(r.run_id, null);
  assert.equal(r.message!.run_id, r.run_id);
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, 0);

  const r2 = await runRoleTurn(deps(s, adapter), call(s, { signal: ac.signal }));
  assert.equal(r2.status, "stopped");
  assert.equal(r2.run_id, null);
  assert.equal(jobs.length, 1);
});

test("роль убрали из чата во время хода — skipped, в ленте ни критики, ни сообщения об остановке или сбое", async (t) => {
  const s = setup(t);
  owner(s, "думай");
  const count = () => Number((s.db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ?").get(s.chat.id) as { n: number }).n);
  const before = count();
  for (const outcome of ["ok", "stopped", "failed"] as const) {
    if (outcome !== "ok") addChatRole(s.db, s.chat.id, "architect");
    const ac = new AbortController();
    const { adapter, jobs } = stub([
      async function* () {
        assert.equal(removeChatRole(s.db, s.chat.id, "architect"), true);
        if (outcome === "ok") {
          yield { type: "text", text: "Критика убранной роли" };
          yield usage(0.1);
          yield { type: "end", exit_code: 0 };
        } else if (outcome === "stopped") {
          ac.abort();
          yield { type: "end", exit_code: null, error: "остановлен" };
        } else {
          yield { type: "end", exit_code: 1, error: "движок упал" };
        }
      },
    ]);
    const r = await runRoleTurn(deps(s, adapter), call(s, { signal: ac.signal }));
    assert.equal(jobs.length, 1, outcome);
    assert.equal(r.status, "skipped", outcome);
    assert.equal(r.message, null, outcome);
    assert.equal(count(), before, outcome);
  }
  assert.equal(s.events.filter((e) => e.type === "chat.message").length, 0);
});

test("сбой движка и пустой ответ — «<роль> не ответил: …» с run_id, отметка прочитанного не двигается", async (t) => {
  const s = setup(t);
  owner(s, "x");
  const { adapter } = stub([
    async function* () {
      yield { type: "end", exit_code: 1, error: "движок упал" };
    },
    async function* () {
      yield { type: "text", text: "  " };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  const r1 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r1.status, "failed");
  assert.equal(r1.message!.text, "Архитектор не ответил: движок упал");
  assert.equal(r1.message!.run_id, r1.run_id);
  const r2 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r2.status, "failed");
  assert.equal(r2.message!.text, "Архитектор не ответил: пустой ответ");
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, 0);
});

test("лимит движка без текста ошибки — «<роль> не ответил: <текст лимита>»", async (t) => {
  const s = setup(t);
  owner(s, "x");
  const { adapter } = stub([
    async function* () {
      yield { type: "text", text: "Claude AI usage limit reached|1764900000" };
      yield { type: "end", exit_code: 1 };
    },
  ]);
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "failed");
  assert.equal(r.message!.text, "Архитектор не ответил: Claude AI usage limit reached|1764900000");
  assert.equal(r.message!.kind, "system");
});

test("папка kb: полное задание выгружает её; продолжение берёт готовую без выгрузки; нет папки или это файл — без kb", async (t) => {
  const s = setup(t);
  insertPage(s.db, {
    project_id: s.pid,
    parent_id: null,
    kind: "free",
    title: "Схема данных",
    body: "Таблицы",
    position: 0,
    author: KB_OWNER,
    author_kind: "owner",
    created: "2026-12-03 10:00:00",
  });
  owner(s, "раз");
  const dir = path.join(s.dir, `chat-${s.chat.id}`, "role-architect");
  const kbPath = path.join(dir, "kb");
  const { adapter, jobs } = stub([reply("a", "sess-1")]);

  // полное задание — kb выгружена, папка в allow
  await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(jobs[0]!.resumeSessionId, undefined);
  assert.equal(jobs[0]!.kbDir, kbPath);
  assert.deepEqual(jobs[0]!.chatIsolation!.allow, [dir, kbPath]);
  assert.match(fs.readFileSync(path.join(kbPath, "INDEX.md"), "utf8"), /Схема данных/);

  // продолжение — та же папка, заново не выгружается (новой страницы в ней нет)
  insertPage(s.db, {
    project_id: s.pid,
    parent_id: null,
    kind: "free",
    title: "Новая страница",
    body: "x",
    position: 1,
    author: KB_OWNER,
    author_kind: "owner",
    created: "2026-12-03 10:01:00",
  });
  owner(s, "два");
  await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(jobs[1]!.resumeSessionId, "sess-1");
  assert.equal(jobs[1]!.kbDir, kbPath);
  assert.deepEqual(jobs[1]!.chatIsolation!.allow, [dir, kbPath]);
  assert.doesNotMatch(fs.readFileSync(path.join(kbPath, "INDEX.md"), "utf8"), /Новая страница/);

  // папку kb удалили — stat падает: продолжение без kb, лишнего в allow нет
  fs.rmSync(kbPath, { recursive: true, force: true });
  owner(s, "три");
  await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(jobs[2]!.resumeSessionId, "sess-1");
  assert.equal(jobs[2]!.kbDir, undefined);
  assert.deepEqual(jobs[2]!.chatIsolation!.allow, [dir]);

  // на месте kb файл, а не папка — тоже без kb
  fs.writeFileSync(kbPath, "не папка");
  owner(s, "четыре");
  await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(jobs[3]!.resumeSessionId, "sess-1");
  assert.equal(jobs[3]!.kbDir, undefined);
  assert.deepEqual(jobs[3]!.chatIsolation!.allow, [dir]);
});

test("адаптер бросает — функция не бросает, системное сообщение", async (t) => {
  const s = setup(t);
  owner(s, "x");
  const { adapter } = stub([reply("x")], {
    run() {
      throw new Error("нет бинаря");
    },
  });
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "failed");
  assert.match(r.message!.text, /^Архитектор не ответил: .*нет бинаря/);
});

test("нет чата, нет роли в чате — skipped без сообщений; отключённый проект — системное сообщение", async (t) => {
  const s = setup(t);
  owner(s, "x");
  const { adapter, jobs } = stub([reply("x")]);
  const r1 = await runRoleTurn(deps(s, adapter), call(s, { chat_id: 9999 }));
  const r2 = await runRoleTurn(deps(s, adapter), call(s, { role_key: "security" }));
  assert.equal(r1.status, "skipped");
  assert.equal(r1.message, null);
  assert.equal(r2.status, "skipped");
  assert.equal(r2.message, null);
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  const r3 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r3.status, "skipped");
  assert.equal(r3.message!.text, "Архитектор не запущен: проект отключён");
  assert.equal(jobs.length, 0);
});

test("пустой чат: роль запускается без треда, отметка прочитанного остаётся 0", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stub([reply("Пока обсуждать нечего", "s1")]);
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "answered");
  assert.doesNotMatch(jobs[0]!.prompt, /thread\.md/);
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, 0);
});

test("сообщение, пришедшее во время хода, роль не отмечает увиденным", async (t) => {
  const s = setup(t);
  const m1 = owner(s, "первое");
  const { adapter } = stub([
    async function* () {
      owner(s, "вдогонку");
      yield { type: "text", text: "о первом" };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, m1.id);
});

test("две роли одного чата — разные папки и сессии", async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chat.id, "security");
  owner(s, "x");
  // сессия по папке хода: роли идут параллельно, порядок запусков не задан
  const { adapter, jobs } = stub([
    async function* (job) {
      job.onSession?.(`s-${path.basename(job.outDir!)}`);
      yield { type: "text", text: "ответ" };
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  ]);
  const [ra, rb] = await Promise.all([runRoleTurn(deps(s, adapter), call(s)), runRoleTurn(deps(s, adapter), call(s, { role_key: "security" }))]);
  assert.equal(ra.status, "answered");
  assert.equal(rb.status, "answered");
  assert.notEqual(jobs[0]!.outDir, jobs[1]!.outDir);
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.session_id, "s-role-architect");
  assert.equal(getChatRoleSession(s.db, s.chat.id, "security")!.session_id, "s-role-security");
  assert.equal(rb.message!.author, "role:security");
});

const countRuns = (s: S) => Number((s.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n);

test("модель роли удалена из каталога — skipped с понятным сообщением, движок и run не созданы, сессия роли цела", async (t) => {
  const s = setup(t);
  owner(s, "x");
  setRoleModel(s.db, "architect", SONNET);
  const { adapter, jobs } = stub([reply("x", "sess-x")]);
  const before = getChatRoleSession(s.db, s.chat.id, "architect");
  const runsBefore = countRuns(s);
  s.db.prepare("DELETE FROM models WHERE engine = 'claude' AND model_id = ?").run(SONNET);

  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "skipped");
  assert.equal(r.run_id, null);
  assert.equal(r.message!.kind, "system");
  assert.equal(r.message!.role_key, "architect");
  assert.equal(r.message!.text, `Архитектор не запущен: модели ${SONNET} нет в каталоге моделей — смените модель роли`);
  assert.equal(jobs.length, 0);
  assert.equal(countRuns(s), runsBefore);
  const systems = s.db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ? AND kind = 'system'").get(s.chat.id) as { n: number };
  assert.equal(Number(systems.n), 1);
  assert.deepEqual(getChatRoleSession(s.db, s.chat.id, "architect"), before);
});

test("модель не Claude (строку в каталоге держит другой движок) — ход роли не запускается", async (t) => {
  const s = setup(t);
  owner(s, "x");
  setRoleModel(s.db, "architect", SONNET);
  s.db.prepare("UPDATE models SET engine = 'codex' WHERE engine = 'claude' AND model_id = ?").run(SONNET);
  const { adapter, jobs } = stub([reply("x")]);
  const r = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r.status, "skipped");
  assert.match(r.message!.text, /модели claude-sonnet-5-5 нет в каталоге моделей/);
  assert.equal(jobs.length, 0);
});

test("роль убрали и добавили снова: полное задание без resume, тред с первым сообщением и прежним ответом по одному разу", async (t) => {
  const s = setup(t);
  owner(s, "Уникальный первый вопрос");
  const { adapter, jobs } = stub([reply("Уникальный прежний ответ", "sess-1"), reply("Второй ответ", "sess-2")]);
  const r1 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r1.status, "answered");
  const seen = getChatRoleSession(s.db, s.chat.id, "architect")!;
  assert.ok(seen.seen_id > 0);
  assert.equal(seen.session_id, "sess-1");

  assert.equal(removeChatRole(s.db, s.chat.id, "architect"), true);
  addChatRole(s.db, s.chat.id, "architect");
  assert.deepEqual(getChatRoleSession(s.db, s.chat.id, "architect"), { session_id: null, model: null, seen_id: 0 });
  const m2 = owner(s, "Вопрос после возвращения роли");

  const r2 = await runRoleTurn(deps(s, adapter), call(s));
  assert.equal(r2.status, "answered");
  assert.equal(r2.resumed, false);
  assert.equal(jobs[1]!.resumeSessionId, undefined);
  assert.equal(jobs[1]!.resumePrompt, undefined);
  const thread = fs.readFileSync(path.join(s.dir, `chat-${s.chat.id}`, "role-architect", "thread.md"), "utf8");
  for (const text of ["Уникальный первый вопрос", "Уникальный прежний ответ", "Вопрос после возвращения роли"]) {
    assert.equal(thread.split(text).length - 1, 1, `«${text}» в треде один раз`);
  }
  assert.equal(getChatRoleSession(s.db, s.chat.id, "architect")!.seen_id, m2.id);
});
