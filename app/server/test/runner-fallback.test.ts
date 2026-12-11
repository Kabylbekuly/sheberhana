import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent, Task } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema, DEFAULT_RELIABILITY_SETTINGS } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, getTask, insertTask, listEvents } from "../src/db/tasks.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { setFallback, setProjectFallback, setReliabilitySettings } from "../src/db/fallback.ts";
import { nowSecond } from "../src/core/time.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { chainOrigin, fallbackLinks, fallbackNote, lastChainStep, linkIndex } from "../src/runner/fallback.ts";

// Запасная цепочка: после сбоя задача проходит звенья по порядку, на каждом — retries попыток.

const ID = "SPR-1-A-CHAIN";
const CAPPED = "повтор невозможен: потолок: 3 запуска по запасной цепочке — нужна проверка владельца";
const EXHAUSTED = "повтор невозможен: других движков нет (запасная цепочка исчерпана)";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chain-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: ID, scope: [`src/${ID}/`] }));
  const runs: string[] = [];
  const opts = (engines: Record<string, EngineAdapter>): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "a",
    engines,
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
  });
  const texts = () => listEvents(db, pid, ID).map((e) => e.text);
  const notes = () => texts().filter((x) => x.startsWith("повтор на "));
  return { db, pid, board, opts, texts, notes, runs };
}

const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };

/** Движок, который выходит, не закрыв задачу, и запоминает каждый запуск по задаче (движок и модель); ping отвечает. */
function quitting(name: string, runs: string[]): EngineAdapter {
  return {
    name,
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) runs.push(job.model ? `${name}:${job.model}` : name);
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

/** Движок, который не стартует (код 3); ping отвечает. */
function broken(name: string, runs: string[]): EngineAdapter {
  return {
    name,
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      runs.push(name);
      yield { type: "end", exit_code: 3, error: "упал" };
    },
  };
}

const QUIT_REASON = /: прошлый запуск \w+ вышел, не закрыв задачу; в рабочей копии \d+ изменённых файлов — проверь их, доделай и закрой$/;

test("цепочка из трёх звеньев с retries 2: две попытки на звене, потом следующее; потолок трёх повторов — пауза", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 2 });
  const r = await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) }));
  assert.equal(r.reason, "задач больше нет, выхожу");
  assert.deepEqual(s.runs, ["a", "a", "b", "b"]);
  const heads = s.notes().map((x) => x.slice(0, x.indexOf("): ") + 1));
  assert.deepEqual(heads, [
    "повтор на a (запасная цепочка: звено 1 из 3, попытка 2 из 2)",
    "повтор на b (запасная цепочка: звено 2 из 3, попытка 1 из 2)",
    "повтор на b (запасная цепочка: звено 2 из 3, попытка 2 из 2)",
  ]);
  for (const n of s.notes()) assert.match(n, QUIT_REASON);
  assert.match(s.notes()[1]!, /: прошлый запуск a вышел/);
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "w1 завершился, не закрыв задачу");
  assert.ok(s.texts().includes(CAPPED), s.texts().join("\n"));
});

test("сбой старта идёт по цепочке с причиной сбоя в заметке; на том же звене не повторяется", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }], retries: 2 });
  await runWorker(s.opts({ a: broken("a", s.runs), b: quitting("b", s.runs) }));
  assert.deepEqual(s.runs, ["a", "b", "b"]);
  assert.equal(s.notes()[0], "повтор на b (запасная цепочка: звено 2 из 2, попытка 1 из 2): движок a не запустился (код 3): упал");
  assert.equal(s.notes()[1], "повтор на b (запасная цепочка: звено 2 из 2, попытка 2 из 2): прошлый запуск b вышел, не закрыв задачу; в рабочей копии 0 изменённых файлов — проверь их, доделай и закрой");
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

test("звено с лимитом и звено без ответа на ping пропускаются", async (t) => {
  const s = await setup(t);
  setLimitHit(s.db, {
    engine: "limited",
    text: "лимит",
    time: nowSecond(),
    until: nowSecond(new Date(Date.now() + 3600_000)),
    until_known: true,
    project_id: s.pid,
    task_id: ID,
    run_id: null,
    agent: "w1",
  });
  const silent: EngineAdapter = {
    name: "silent",
    async *run(): AsyncGenerator<EngineEvent> {
      yield { type: "end", exit_code: 1, error: "нет входа" };
    },
  };
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "limited" }, { engine: "silent" }, { engine: "c" }], retries: 1 });
  await runWorker(s.opts({ a: quitting("a", s.runs), limited: quitting("limited", s.runs), silent, c: quitting("c", s.runs) }));
  assert.deepEqual(s.runs, ["a", "c"]);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0]!, /^повтор на c \(запасная цепочка: звено 4 из 4, попытка 1 из 1\): прошлый запуск a вышел/);
});

test("ненадёжное первое звено уходит на второе место, порядок остальных прежний", async (t) => {
  const s = await setup(t);
  const engines = { a: {}, b: {}, c: {} };
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 1 });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "a").links.map((l) => l.engine), ["a", "b", "c"]);
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "a/": "unreliable", "b/": "unreliable" } });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "a").links.map((l) => l.engine), ["c", "a", "b"]);
  // все ненадёжные — порядок как задан
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "a/": "unreliable", "b/": "unreliable", "c/": "unreliable" } });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "a").links.map((l) => l.engine), ["a", "b", "c"]);
});

test("ненадёжное первое звено: задача с него идёт к началу цепочки", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 1 });
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "a/": "unreliable" } });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) }));
  // цепочка [b, a, c]: a — звено 2, дальше c
  assert.deepEqual(s.runs, ["a", "c"]);
  assert.match(s.notes()[0]!, /^повтор на c \(запасная цепочка: звено 3 из 3, попытка 1 из 1\)/);
});

test("звенья с движком, которого нет в сервисе, пропускаются; без цепочки — текущий и остальные", async (t) => {
  const s = await setup(t);
  const engines = { a: {}, b: {}, c: {} };
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "b"), { links: [{ engine: "b" }, { engine: "a" }, { engine: "c" }], retries: 1 });
  setFallback(s.db, { links: [{ engine: "x" }, { engine: "c", model: "m" }, { engine: "a" }], retries: 3 });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "b"), { links: [{ engine: "c", model: "m" }, { engine: "a" }], retries: 3 });
});

test("снятие с паузы начинает цепочку заново", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }], retries: 2 });
  const engines = { a: quitting("a", s.runs), b: quitting("b", s.runs) };
  await runWorker(s.opts(engines));
  assert.deepEqual(s.runs, ["a", "a", "b", "b"]);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  s.board.resume(s.pid, ID);
  const before = s.texts().length;
  await runWorker(s.opts(engines));
  // после снятия паузы на звене b снова две попытки
  assert.deepEqual(s.runs.slice(4), ["b", "b"]);
  const fresh = s.texts().slice(before).filter((x) => x.startsWith("повтор на "));
  assert.equal(fresh.length, 1);
  assert.match(fresh[0]!, /^повтор на b \(запасная цепочка: звено 2 из 2, попытка 2 из 2\)/);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

test("цепочка проекта сильнее общей", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }], retries: 1 });
  setProjectFallback(s.db, s.pid, { links: [{ engine: "a" }, { engine: "c" }], retries: null });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) }));
  assert.deepEqual(s.runs, ["a", "c"]);
  assert.match(s.notes()[0]!, /^повтор на c \(запасная цепочка: звено 2 из 2, попытка 1 из 1\)/);
});

test("модель звена попадает в задачу и в заметку; на звене с моделью цепочка не начинается заново", async (t) => {
  const s = await setup(t);
  s.board.update(s.pid, ID, { model: "claude-opus-5-5" });
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b", model: "m-b" }], retries: 1 });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs) }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.engine, "b");
  assert.equal(task.model, "m-b");
  // на a модель claude-opus-5-5 не передаётся (её нет у движка a), на b — модель звена
  assert.deepEqual(s.runs, ["a", "b:m-b"]);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0]!, /^повтор на b m-b \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): прошлый запуск a вышел/);
  assert.ok(!s.notes()[0]!.includes("сброшена"));
  assert.equal(task.status, "hold");
});

test("lastChainStep, chainOrigin, linkIndex: разбор журнала и совпадение звена", () => {
  const note = fallbackNote({ engine: "b", model: "m" }, 2, 3, 1, 2, "движок a не запустился (код 3): x");
  assert.equal(note, "повтор на b m (запасная цепочка: звено 2 из 3, попытка 1 из 2): движок a не запустился (код 3): x");
  assert.deepEqual(lastChainStep([note]), { engine: "b", model: "m", attempt: 1 });
  assert.deepEqual(lastChainStep(["повтор на c (запасная цепочка: звено 3 из 3, попытка 2 из 2): прошлый запуск b вышел"]), {
    engine: "c",
    attempt: 2,
  });
  // заметка до цепочки — одна попытка
  assert.deepEqual(lastChainStep(["повтор на b: прошлый запуск a вышел, не закрыв задачу"]), { engine: "b", attempt: 1 });
  assert.equal(lastChainStep([note, "снята с hold, вернулась в new"]), null);
  assert.equal(lastChainStep([]), null);
  assert.equal(chainOrigin([note, "повтор на c (запасная цепочка: звено 3 из 3, попытка 1 из 2): прошлый запуск b вышел"], "c"), "a");
  assert.equal(chainOrigin(["повтор на b: прошлый запуск a вышел, не закрыв задачу"], "b"), "a");
  assert.equal(chainOrigin([note, "снята с hold, вернулась в new"], "b"), "b");
  const links = [{ engine: "a" }, { engine: "b", model: "m" }, { engine: "b" }];
  assert.equal(linkIndex(links, "b", "m"), 1);
  assert.equal(linkIndex(links, "b", "other"), 2);
  assert.equal(linkIndex(links, "z", null), -1);
});

test("цепочка по умолчанию: ненадёжный antigravity выходит без закрытия, codex на лимите — переход на claude, обратно не идёт", async (t) => {
  const s = await setup(t);
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "antigravity/": "unreliable" } });
  setLimitHit(s.db, {
    engine: "codex",
    text: "лимит",
    time: nowSecond(),
    until: nowSecond(new Date(Date.now() + 3600_000)),
    until_known: true,
    project_id: s.pid,
    task_id: ID,
    run_id: null,
    agent: "w1",
  });
  const engines = {
    antigravity: quitting("antigravity", s.runs),
    claude: quitting("claude", s.runs),
    codex: quitting("codex", s.runs),
  };
  // цепочка по умолчанию: claude перенесён перед ненадёжным antigravity → [claude, antigravity, codex]
  assert.deepEqual(
    fallbackLinks(s.db, s.pid, engines, "antigravity").links.map((l) => l.engine),
    ["claude", "antigravity", "codex"],
  );
  await runWorker({ ...s.opts(engines), engine: "antigravity" });
  assert.deepEqual(s.runs.map((x) => x.split(":")[0]), ["antigravity", "claude"]);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0]!, /^повтор на claude \(запасная цепочка: звено 1 из 3, попытка 1 из 1\): прошлый запуск antigravity вышел/);
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.engine, "claude");
  assert.equal(task.status, "hold");
  assert.ok(s.texts().includes(EXHAUSTED), s.texts().join("\n"));
});

test("цепочка по умолчанию: ненадёжный antigravity при двух попытках и снятии паузы идёт по звеньям до потолка", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [], retries: 2 });
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "antigravity/": "unreliable" } });
  const engines = {
    antigravity: quitting("antigravity", s.runs),
    claude: quitting("claude", s.runs),
    codex: quitting("codex", s.runs),
  };
  await runWorker({ ...s.opts(engines), engine: "antigravity" });
  assert.deepEqual(
    s.runs.map((x) => x.split(":")[0]),
    ["antigravity", "antigravity", "claude", "claude"],
  );
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");

  // после снятия паузы пройденные звенья забываются: с antigravity снова идёт на claude
  s.board.update(s.pid, ID, { engine: "antigravity" });
  s.board.resume(s.pid, ID);
  setLimitHit(s.db, {
    engine: "codex",
    text: "лимит",
    time: nowSecond(),
    until: nowSecond(new Date(Date.now() + 3600_000)),
    until_known: true,
    project_id: s.pid,
    task_id: ID,
    run_id: null,
    agent: "w1",
  });
  await runWorker({ ...s.opts(engines), engine: "antigravity" });
  assert.deepEqual(
    s.runs.slice(4).map((x) => x.split(":")[0]),
    ["antigravity", "antigravity", "claude", "claude"],
  );
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

test("цепочка по умолчанию: лимит ненадёжного antigravity при лимите codex переводит задачу на claude", async (t) => {
  const s = await setup(t);
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "antigravity/": "unreliable" } });
  setLimitHit(s.db, {
    engine: "codex",
    text: "лимит",
    time: nowSecond(),
    until: nowSecond(new Date(Date.now() + 3600_000)),
    until_known: true,
    project_id: s.pid,
    task_id: ID,
    run_id: null,
    agent: "w1",
  });
  const limitedAntigravity: EngineAdapter = {
    name: "antigravity",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      s.runs.push("antigravity");
      yield { type: "end", exit_code: 1, error: "usage limit reached" };
    },
  };
  await runWorker({
    ...s.opts({
      antigravity: limitedAntigravity,
      claude: quitting("claude", s.runs),
      codex: quitting("codex", s.runs),
    }),
    engine: "antigravity",
  });
  assert.deepEqual(s.runs.map((x) => x.split(":")[0]), ["antigravity", "claude"]);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0]!, /^повтор на claude \(запасная цепочка: звено 1 из 3, попытка 1 из 1\): лимит движка antigravity/);
  assert.equal(getTask(s.db, s.pid, ID)!.engine, "claude");
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

// ---------- правило сбоев: отключённая пара в запасной цепочке ----------

let failSeq = 0;
/** Четыре законченных запуска пары двое суток назад, `fails` из них — «вышел, не закрыв». */
function pairRuns(db: ReturnType<typeof openDb>, pid: number, engine: string, model: string | undefined, fails: number): void {
  for (let k = 0; k < 4; k++) {
    const id = `SPR-1-A-F${++failSeq}`;
    const at = new Date(Date.now() - 48 * 3600_000 + failSeq * 1000);
    const task: Task = {
      id, project_id: pid, title: "t", sprint: 1, area: "A", priority: "P1", status: "done", branch: `task/${id}`,
      scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: nowSecond(at).slice(0, 16), updated: nowSecond(at).slice(0, 16),
    };
    insertTask(db, task, "");
    const r = insertRun(db, { project_id: pid, task_id: id, agent: "auto-1", role: "worker", engine, ...(model ? { model } : {}), started: nowSecond(at) });
    const end = nowSecond(new Date(at.getTime() + 30_000));
    finishRun(db, r.id, { finished: end, status: "ok", exit_code: 0, seconds: 30 });
    if (k < fails) addEvent(db, pid, id, end.slice(0, 16), "sheber", "auto-1 завершился, не закрыв задачу");
  }
}
const FAIL_RULE = { enabled: true, days: 7, min_runs: 3, max_failure_share: 0.2 };

test("правило сбоев: цепочка не начинается с отключённой пары и пропускает её, пока есть другие звенья", async (t) => {
  const s = await setup(t);
  const engines = { a: {}, b: {}, c: {} };
  const names = () => fallbackLinks(s.db, s.pid, engines, "a").links.map((l) => (l.model ? `${l.engine}:${l.model}` : l.engine));
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, fail_rule: FAIL_RULE });
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b", model: "m1" }, { engine: "b", model: "m2" }, { engine: "c" }], retries: 1 });
  assert.deepEqual(names(), ["a", "b:m1", "b:m2", "c"]);
  // пара a/ (движок без модели): 3 сбоя из 4; пара b/m1: 2 из 4; b/m2 и c — без сбоев
  pairRuns(s.db, s.pid, "a", undefined, 3);
  pairRuns(s.db, s.pid, "b", "m1", 2);
  pairRuns(s.db, s.pid, "b", "m2", 0);
  pairRuns(s.db, s.pid, "c", undefined, 0);
  assert.deepEqual(names(), ["b:m2", "c"], "отключённые пары убраны, порядок остальных прежний");
  // правило выключено — цепочка как задана
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, fail_rule: { ...FAIL_RULE, enabled: false } });
  assert.deepEqual(names(), ["a", "b:m1", "b:m2", "c"]);
  // слово владельца «надёжный» возвращает звено
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, fail_rule: FAIL_RULE, overrides: { "a/": "reliable" } });
  assert.deepEqual(names(), ["a", "b:m2", "c"]);
  // отключены все звенья — цепочка как задана
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, fail_rule: FAIL_RULE });
  pairRuns(s.db, s.pid, "b", "m2", 4);
  pairRuns(s.db, s.pid, "c", undefined, 4);
  assert.deepEqual(names(), ["a", "b:m1", "b:m2", "c"]);
});

test("правило сбоев: звено без модели отключено, когда отключены все пары его движка с запусками", async (t) => {
  const s = await setup(t);
  const engines = { a: {}, b: {}, c: {} };
  const names = () => fallbackLinks(s.db, s.pid, engines, "a").links.map((l) => l.engine);
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, fail_rule: FAIL_RULE });
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 1 });
  pairRuns(s.db, s.pid, "b", "m1", 3);
  assert.deepEqual(names(), ["a", "c"]);
  // у движка появилась пара без сбоев — звено без модели снова в цепочке
  pairRuns(s.db, s.pid, "b", "m2", 0);
  assert.deepEqual(names(), ["a", "b", "c"]);
});

test("правило сбоев: после сбоя задача идёт мимо отключённого звена на следующее", async (t) => {
  const s = await setup(t);
  setReliabilitySettings(s.db, { ...DEFAULT_RELIABILITY_SETTINGS, fail_rule: FAIL_RULE });
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 1 });
  pairRuns(s.db, s.pid, "b", undefined, 3);
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) }));
  assert.equal(s.runs.includes("b"), false, s.runs.join(","));
  assert.deepEqual(s.runs.slice(0, 2), ["a", "c"]);
  assert.match(s.notes()[0]!, /^повтор на c \(запасная цепочка: звено 2 из 2, попытка 1 из 1\)/);
});
