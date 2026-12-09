import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { activeEngineFaults, ENGINE_FAULT_MS, engineFaulty, listEngineFaults, markEngineFault } from "../src/db/engine-faults.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setFallback } from "../src/db/fallback.ts";
import { setSetting } from "../src/db/settings.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const NOW = new Date("2026-12-09T12:00:00");

function memDb() {
  const db = openDb(":memory:");
  insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), "2026-12-09 10:00");
  return db;
}

test("markEngineFault: срок по умолчанию 30 минут; пометка действует до until, после — нет", () => {
  const db = memDb();
  assert.equal(ENGINE_FAULT_MS, 30 * 60_000);
  const f = markEngineFault(db, { engine: "claude", model: "claude-sonnet-5-5", reason: "сбой окружения" }, NOW);
  assert.equal(f.until, nowSecond(new Date(NOW.getTime() + ENGINE_FAULT_MS)));
  assert.equal(f.time, nowSecond(NOW));
  assert.deepEqual(activeEngineFaults(db, NOW), [f]);
  assert.equal(engineFaulty(db, "claude", "claude-sonnet-5-5", NOW), true);
  const before = new Date(NOW.getTime() + ENGINE_FAULT_MS - 1000);
  assert.equal(engineFaulty(db, "claude", "claude-sonnet-5-5", before), true);
  const after = new Date(NOW.getTime() + ENGINE_FAULT_MS);
  assert.equal(engineFaulty(db, "claude", "claude-sonnet-5-5", after), false);
  assert.deepEqual(activeEngineFaults(db, after), []);
  // запись остаётся, но уже не действует
  assert.equal(listEngineFaults(db).length, 1);
});

test("markEngineFault: свой until; повтор той же пары перезаписывает, другая модель — отдельная пометка", () => {
  const db = memDb();
  const until = nowSecond(new Date(NOW.getTime() + 5 * 60_000));
  markEngineFault(db, { engine: "codex", reason: "cli не отвечает", until }, NOW);
  assert.equal(engineFaulty(db, "codex", null, NOW), true);
  assert.equal(engineFaulty(db, "codex", "gpt-6", NOW), true);
  assert.equal(engineFaulty(db, "codex", null, new Date(NOW.getTime() + 6 * 60_000)), false);
  markEngineFault(db, { engine: "claude", model: "m1", reason: "сбой 1" }, NOW);
  const f2 = markEngineFault(db, { engine: "claude", model: "m1", reason: "сбой 2" }, NOW);
  assert.equal(listEngineFaults(db).length, 2);
  assert.equal(activeEngineFaults(db, NOW).find((f) => f.engine === "claude")!.reason, f2.reason);
  markEngineFault(db, { engine: "claude", model: "m2", reason: "сбой 3" }, NOW);
  assert.equal(listEngineFaults(db).length, 3);
});

test("engineFaulty: пометка модели не задевает другие модели и движок без модели; пометка движка задевает все", () => {
  const db = memDb();
  markEngineFault(db, { engine: "claude", model: "claude-sonnet-5-5", reason: "сбой" }, NOW);
  assert.equal(engineFaulty(db, "claude", "claude-sonnet-5-5", NOW), true);
  assert.equal(engineFaulty(db, "claude", "claude-opus-5-5", NOW), false);
  assert.equal(engineFaulty(db, "claude", null, NOW), false);
  assert.equal(engineFaulty(db, "codex", "claude-sonnet-5-5", NOW), false);
  markEngineFault(db, { engine: "codex", reason: "сбой всего движка" }, NOW);
  assert.equal(engineFaulty(db, "codex", null, NOW), true);
  assert.equal(engineFaulty(db, "codex", "gpt-6", NOW), true);
});

test("битые записи пропускаются; activeEngineFaults — новые сначала", () => {
  const db = memDb();
  setSetting(db, "engine_fault.broken/", "{не json");
  setSetting(db, "engine_fault.short/", JSON.stringify({ engine: "short" }));
  const older = markEngineFault(db, { engine: "a", reason: "раньше" }, new Date(NOW.getTime() - 60_000));
  const newer = markEngineFault(db, { engine: "b", reason: "позже" }, NOW);
  assert.deepEqual(activeEngineFaults(db, NOW), [newer, older]);
  assert.equal(listEngineFaults(db).length, 2);
});

// Запасная цепочка исполнителя: сбойный движок (или пара) пропускается, лимит и ping — как раньше.

const ID = "SPR-1-A-FAULT";

async function chainSetup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fault-")));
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
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-09 10:00");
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
  return { db, pid, board, opts, texts, runs };
}

const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };

/** Движок, который выходит, не закрыв задачу, и запоминает каждый запуск по задаче; ping отвечает. */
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

test("цепочка пропускает сбойный движок целиком; несбойные звенья проходят как раньше", async (t) => {
  const s = await chainSetup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 1 });
  markEngineFault(s.db, { engine: "b", reason: "сбой окружения" });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) }));
  assert.deepEqual(s.runs, ["a", "c"]);
  assert.match(s.texts().find((x) => x.startsWith("повтор на "))!, /^повтор на c \(запасная цепочка: звено 3 из 3, попытка 1 из 1\)/);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

test("цепочка пропускает сбойную пару движок/модель, другая модель того же движка годится", async (t) => {
  const s = await chainSetup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b", model: "m1" }, { engine: "b", model: "m2" }], retries: 1 });
  markEngineFault(s.db, { engine: "b", model: "m1", reason: "сбой окружения" });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs) }));
  assert.deepEqual(s.runs, ["a", "b:m2"]);
  assert.equal(getTask(s.db, s.pid, ID)!.model, "m2");
});

test("сбойная модель текущего движка не даёт повтор на том же звене даже при запасе попыток", async (t) => {
  const s = await chainSetup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }], retries: 2 });
  s.board.update(s.pid, ID, { engine: "a", model: "m1" });
  markEngineFault(s.db, { engine: "a", model: "m1", reason: "сбой окружения" });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs) }));
  // звено a без модели сохранило бы m1 — сбойная пара пропускается, задача уходит на b
  assert.deepEqual(s.runs, ["a:m1", "b", "b"]);
  assert.equal(getTask(s.db, s.pid, ID)!.engine, "b");
});

test("истёкшая пометка снова пускает движок в цепочку", async (t) => {
  const s = await chainSetup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }], retries: 1 });
  markEngineFault(s.db, { engine: "b", reason: "сбой окружения", until: nowSecond(new Date(Date.now() - 1000)) });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs) }));
  assert.deepEqual(s.runs, ["a", "b"]);
});
