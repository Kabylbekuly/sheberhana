import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { setFallback, setProjectFallback } from "../src/db/fallback.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { start } from "../src/main.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { fallbackLinks } from "../src/runner/fallback.ts";

// Платный движок (`paid: true`, например claude-api) не попадает в запасную цепочку по умолчанию,
// но работает в явно настроенной цепочке; сервис регистрирует `claude-api` с ключом `<home>/anthropic-key`.

const ID = "SPR-52-A-PAID";
const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-paid-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-02 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: ID, scope: [`src/${ID}/`] }));
  const runs: string[] = [];
  const opts = (engines: Record<string, EngineAdapter>, extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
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
    ...extra,
  });
  const texts = () => listEvents(db, pid, ID).map((e) => e.text);
  const notes = () => texts().filter((x) => x.startsWith("повтор на "));
  return { db, pid, board, opts, texts, notes, runs };
}

/** Движок, который выходит, не закрыв задачу; запоминает каждый запуск по задаче; ping отвечает. */
function quitting(name: string, runs: string[], paid?: boolean): EngineAdapter {
  return {
    name,
    ...(paid ? { paid: true } : {}),
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) runs.push(name);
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

/** codex упирается в spend cap на задаче; ping отвечает. */
function codexCap(runs: string[]): EngineAdapter {
  return {
    name: "codex",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      runs.push("codex");
      yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
    },
  };
}

test("без настройки цепочки: сбой не уходит на платный движок (даже с агентом на нём), а уходит на бесплатный", async (t) => {
  const s = await setup(t);
  // агент-исполнитель на платном движке не должен затягивать платный движок в цепочку по умолчанию
  insertAgent(s.db, { name: "api-worker", role: "worker", engine: "claude-api", allowed_commands: [] });
  const engines = {
    a: quitting("a", s.runs),
    "claude-api": quitting("claude-api", s.runs, true),
    free: quitting("free", s.runs),
  };
  await runWorker(s.opts(engines));
  assert.deepEqual(s.runs, ["a", "free"]);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0]!, /^повтор на free \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): прошлый запуск a вышел/);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

test("без настройки цепочки: если запасной только платный — после сбоя задача встаёт на паузу, платный не запускается", async (t) => {
  const s = await setup(t);
  const engines = {
    a: quitting("a", s.runs),
    "claude-api": quitting("claude-api", s.runs, true),
  };
  await runWorker(s.opts(engines));
  assert.deepEqual(s.runs, ["a"]);
  assert.equal(s.notes().length, 0);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  assert.ok(s.texts().includes("повтор невозможен: других движков нет (запасная цепочка исчерпана)"));
});

test("без настройки цепочки: сбой старта и лимит тоже пропускают платный движок", async (t) => {
  const s1 = await setup(t);
  await runWorker(
    s1.opts({
      a: broken("a", s1.runs),
      "claude-api": quitting("claude-api", s1.runs, true),
      free: quitting("free", s1.runs),
    }),
  );
  assert.deepEqual(s1.runs, ["a", "free"]);
  assert.match(s1.notes()[0]!, /^повтор на free \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): движок a не запустился/);

  // лимит codex: единственный другой движок платный → не переходит, ждёт конца лимита
  const s2 = await setup(t);
  const r = await runWorker(
    s2.opts(
      {
        codex: codexCap(s2.runs),
        "claude-api": quitting("claude-api", s2.runs, true),
      },
      { engine: "codex" },
    ),
  );
  assert.deepEqual(s2.runs, ["codex"]);
  assert.equal(s2.notes().length, 0);
  assert.equal(getTask(s2.db, s2.pid, ID)!.status, "new");
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
});

test("при явном звене claude-api (общая или проектная цепочка): после сбоя и при лимите задача уходит на него", async (t) => {
  const s1 = await setup(t);
  setFallback(s1.db, { links: [{ engine: "a" }, { engine: "claude-api" }], retries: 1 });
  await runWorker(
    s1.opts({
      a: quitting("a", s1.runs),
      "claude-api": quitting("claude-api", s1.runs, true),
      free: quitting("free", s1.runs),
    }),
  );
  assert.deepEqual(s1.runs, ["a", "claude-api"]);
  assert.equal(s1.notes().length, 1);
  assert.match(s1.notes()[0]!, /^повтор на claude-api \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): прошлый запуск a вышел/);
  assert.equal(getTask(s1.db, s1.pid, ID)!.engine, "claude-api");

  // проектная цепочка с явным claude-api на лимите codex
  const s2 = await setup(t);
  setProjectFallback(s2.db, s2.pid, { links: [{ engine: "codex" }, { engine: "claude-api" }], retries: null });
  await runWorker(
    s2.opts(
      {
        codex: codexCap(s2.runs),
        "claude-api": quitting("claude-api", s2.runs, true),
      },
      { engine: "codex" },
    ),
  );
  assert.deepEqual(s2.runs, ["codex", "claude-api"]);
  assert.match(s2.notes()[0]!, /^повтор на claude-api \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): лимит движка codex/);
});

/** Движок, который выходит, не закрыв задачу; запоминает «движок:модель» каждого запуска по задаче. */
function quittingModel(name: string, runs: string[], paid?: boolean): EngineAdapter {
  return {
    name,
    ...(paid ? { paid: true } : {}),
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) runs.push(`${name}:${job.model ?? "-"}`);
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("звено claude-api без модели: подписочная модель задачи сбрасывается, модель по ключу API остаётся", async (t) => {
  // подписочная claude-opus-5-5 (connection cli в каталоге) не уходит в запуск по ключу API
  const s1 = await setup(t);
  s1.board.update(s1.pid, ID, { model: "claude-opus-5-5" });
  setFallback(s1.db, { links: [{ engine: "claude" }, { engine: "claude-api" }], retries: 1 });
  await runWorker(
    s1.opts(
      { claude: quittingModel("claude", s1.runs), "claude-api": quittingModel("claude-api", s1.runs, true) },
      { engine: "claude" },
    ),
  );
  assert.deepEqual(s1.runs, ["claude:claude-opus-5-5", "claude-api:-"]);
  assert.match(s1.notes()[0]!, /^повтор на claude-api .*; модель claude-opus-5-5 не для claude-api — сброшена$/);
  assert.equal(getTask(s1.db, s1.pid, ID)!.model, undefined);

  // модель по ключу API на звене claude-api сохраняется; обратный переход на claude — сбрасывается
  const s2 = await setup(t);
  insertModel(s2.db, {
    provider: "anthropic",
    model_id: "claude-keyed",
    name: "Keyed",
    tier: "mid",
    connection: "api_key",
    price_input: 1,
    price_output: 2,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  s2.board.update(s2.pid, ID, { model: "claude-keyed" });
  setFallback(s2.db, { links: [{ engine: "claude-api" }, { engine: "claude" }], retries: 1 });
  await runWorker(
    s2.opts(
      { "claude-api": quittingModel("claude-api", s2.runs, true), claude: quittingModel("claude", s2.runs) },
      { engine: "claude-api" },
    ),
  );
  assert.equal(s2.runs.length, 2);
  assert.match(s2.notes()[0]!, /^повтор на claude .*; модель claude-keyed не для claude — сброшена$/);

  // модель по ключу API при переходе на явное звено claude-api остаётся в задаче
  const s3 = await setup(t);
  insertModel(s3.db, {
    provider: "anthropic",
    model_id: "claude-keyed",
    name: "Keyed",
    tier: "mid",
    connection: "api_key",
    price_input: 1,
    price_output: 2,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  s3.board.update(s3.pid, ID, { model: "claude-keyed" });
  setFallback(s3.db, { links: [{ engine: "a" }, { engine: "claude-api" }], retries: 1 });
  await runWorker(s3.opts({ a: quittingModel("a", s3.runs), "claude-api": quittingModel("claude-api", s3.runs, true) }));
  assert.deepEqual(s3.runs, ["a:-", "claude-api:claude-keyed"]);
  assert.match(s3.notes()[0]!, /^повтор на claude-api \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): прошлый запуск a вышел/);
  assert.doesNotMatch(s3.notes()[0]!, /сброшена/);
  assert.equal(getTask(s3.db, s3.pid, ID)!.model, "claude-keyed");
});

test("fallbackLinks: по умолчанию платные отброшены (даже если текущий — платный), явное звено сохраняется", async (t) => {
  const s = await setup(t);
  const engines = { a: {}, "claude-api": { paid: true }, b: {} };
  insertAgent(s.db, { name: "paid-worker", role: "worker", engine: "claude-api", allowed_commands: [] });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "a"), { links: [{ engine: "a" }, { engine: "b" }], retries: 1 });
  // старт на платном без цепочки: платный не повторяется, переход только на бесплатные
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "claude-api"), { links: [{ engine: "a" }, { engine: "b" }], retries: 1 });

  setFallback(s.db, { links: [{ engine: "a" }, { engine: "claude-api" }, { engine: "ghost" }], retries: 2 });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "a"), { links: [{ engine: "a" }, { engine: "claude-api" }], retries: 2 });

  // проект обнуляет общую цепочку → снова порядок по умолчанию без платных
  setProjectFallback(s.db, s.pid, { links: [], retries: null });
  assert.deepEqual(fallbackLinks(s.db, s.pid, engines, "a"), { links: [{ engine: "a" }, { engine: "b" }], retries: 2 });
});

test("start() + GET /api/engines: claude-api зарегистрирован, без ключа и при правах 0644 — installed: false с причиной", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-engines-api-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { app, url } = await start({ port: 0, home });
  t.after(async () => {
    await app.close();
  });
  const token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
  const keyFile = path.join(home, "anthropic-key");
  const getClaudeApi = async () => {
    const res = await fetch(`${url}/api/engines`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { name: string; installed: boolean; message?: string }[];
    return body.find((e) => e.name === "claude-api");
  };

  assert.deepEqual(await getClaudeApi(), {
    name: "claude-api",
    installed: false,
    message: `нет файла ключа ${keyFile} — положите туда ключ API Anthropic и выполните chmod 600 ${keyFile}`,
  });

  // файл ключа в home со слишком широкими правами → причина именно про права этого файла
  fs.writeFileSync(keyFile, "sk-ant-test-key\n");
  fs.chmodSync(keyFile, 0o644);
  assert.deepEqual(await getClaudeApi(), {
    name: "claude-api",
    installed: false,
    message: `права файла ключа шире 0600 — выполните chmod 600 ${keyFile}`,
  });
});
