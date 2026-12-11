import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { setFallback } from "../src/db/fallback.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { MAX_CHAIN_RUNS } from "../src/runner/fallback.ts";

// Запасная цепочка: после сбоя задача проходит звенья по порядку, на каждом — retries попыток.

const ID = "SPR-1-A-CAP";
const CAPPED = "повтор невозможен: потолок: 3 запуска по запасной цепочке — нужна проверка владельца";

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


test("потолок: четвёртый повтор не делается, причина называет потолок и число запусков", async (t) => {
  const s = await setup(t);
  assert.equal(MAX_CHAIN_RUNS, 3);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 2 });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) }));
  assert.deepEqual(s.runs, ["a", "a", "b", "b"]);
  assert.equal(s.notes().length, 3);
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.ok(s.texts().includes(CAPPED), s.texts().join("\n"));
});

test("сбой старта не повторяет движок: сразу следующее звено, потом исчерпание", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 3 });
  await runWorker(s.opts({ a: broken("a", s.runs), b: broken("b", s.runs), c: broken("c", s.runs) }));
  assert.deepEqual(s.runs, ["a", "b", "c"]);
  assert.equal(s.notes().length, 2);
  assert.match(s.notes()[0]!, /^повтор на b \(запасная цепочка: звено 2 из 3, попытка 1 из 3\)/);
  assert.match(s.notes()[1]!, /^повтор на c \(запасная цепочка: звено 3 из 3, попытка 1 из 3\)/);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});

test("выход без закрытия по-прежнему повторяется на том же звене (retries)", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }], retries: 2 });
  await runWorker(s.opts({ a: quitting("a", s.runs), b: quitting("b", s.runs) }));
  assert.deepEqual(s.runs, ["a", "a", "b", "b"]);
});

test("снятие паузы сбрасывает счёт потолка", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "a" }, { engine: "b" }, { engine: "c" }], retries: 2 });
  const engines = { a: quitting("a", s.runs), b: quitting("b", s.runs), c: quitting("c", s.runs) };
  await runWorker(s.opts(engines));
  assert.equal(s.runs.length, 4);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  s.board.resume(s.pid, ID);
  await runWorker(s.opts(engines));
  // после снятия паузы снова три повтора (b2, c1, c2), затем снова потолок
  assert.equal(s.runs.length, 8);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  assert.equal(s.texts().filter((x) => x === CAPPED).length, 2);
});
