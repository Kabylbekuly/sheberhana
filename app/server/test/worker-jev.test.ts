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
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { JevAnswer, JevClient } from "../src/routing/jev.ts";

// Исполнитель вышел, не закрыв задачу: Jev по концу лога решает — ждёт владельца, сбой окружения или как раньше.

const ID = "SPR-1-A-JEVEXIT";

/** Движок, который пишет реплику и выходит, не закрыв задачу. */
function quitting(say: string): EngineAdapter {
  return {
    name: "quit",
    async *run(): AsyncGenerator<EngineEvent> {
      yield { type: "text", text: say };
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

function fakeJev(choice: string, confidence: number) {
  const asked: unknown[] = [];
  const client: JevClient = {
    async ask(state) {
      asked.push(state);
      return { exit: { type: "choice", choice, confidence } as JevAnswer };
    },
  };
  return { client, asked };
}

interface RunOpts {
  /** В репозитории есть app/package.json, а node_modules нет: проба окружения не проходит. */
  brokenEnv?: boolean;
  /** Остановить исполнителя через столько мс. */
  stopMs?: number;
}

async function run(t: { after: (fn: () => void) => void }, jev: JevClient | undefined, say: string, o: RunOpts = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-jevexit-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "line\n");
  if (o.brokenEnv) {
    fs.mkdirSync(path.join(repo, "app"));
    fs.writeFileSync(path.join(repo, "app", "package.json"), "{}\n");
  }
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: "Выбрать базу", scope: ["src/"] }));
  const ac = new AbortController();
  if (o.stopMs) {
    const timer = setTimeout(() => ac.abort(), o.stopMs);
    t.after(() => clearTimeout(timer));
  }
  const engine = quitting(say);
  let launches = 0;
  const counted: EngineAdapter = {
    name: "quit",
    run(...a) {
      launches++;
      return engine.run(...a);
    },
  };
  await runWorker({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "quit",
    engines: { quit: counted },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: ac.signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
    logsDir: path.join(root, "logs"),
    jev,
  });
  return { launches, task: getTask(db, pid, ID)!, texts: listEvents(db, pid, ID).map((e) => e.text) };
}

test("Jev: агент ждёт владельца — пауза-вопрос с его репликой, без фразы «не закрыв задачу»", async (t) => {
  const jev = fakeJev("needs_owner", 0.9);
  const r = await run(t, jev.client, "Какую базу брать:\nsqlite или postgres?");
  assert.equal(r.task.status, "hold");
  assert.equal(r.task.hold_reason, "агент ждёт решения владельца: Какую базу брать: sqlite или postgres?");
  assert.ok(r.texts.includes("w1 вышел, не закрыв задачу: ждёт ответа владельца (оценка Jev, уверенность 90%)"));
  assert.ok(!r.texts.some((x) => x.includes("завершился, не закрыв задачу")));
  const state = jev.asked[0] as { task: { title: string }; run_log_tail: string };
  assert.equal(state.task.title, "Выбрать базу");
  assert.match(state.run_log_tail, / text Какую базу брать:\\nsqlite или postgres\?/);
});

test("Jev: первый сбой окружения — возврат в new с маркером, пока проба не проходит; без паузы", async (t) => {
  const r = await run(t, fakeJev("env_failure", 0.85).client, "npm install: EACCES", { brokenEnv: true, stopMs: 1500 });
  assert.equal(r.task.status, "new");
  assert.ok(!r.task.hold_reason);
  assert.equal(r.launches, 1);
  assert.ok(r.texts.some((x) => x.includes("автоповтор после сбоя окружения")));
  assert.equal(r.texts.filter((x) => x === "окружение ещё не восстановлено: задача остаётся в new").length, 1);
  assert.ok(!r.texts.some((x) => x.includes("не закрыв задачу") && x.startsWith("возвращена")));
  assert.ok(!r.texts.some((x) => x.startsWith("возвращена в new: сбой окружения") && x.includes("не закрыв задачу")));
});

test("Jev: сбой окружения повторился — прежняя пауза, повтор был один", async (t) => {
  const r = await run(t, fakeJev("env_failure", 0.85).client, "npm install: EACCES");
  assert.equal(r.launches, 2);
  assert.equal(r.task.status, "hold");
  assert.match(r.task.hold_reason ?? "", /^сбой окружения, повтор на другом движке не поможет/);
  assert.ok(!(r.task.hold_reason ?? "").includes("не закрыв задачу"));
  assert.equal(r.texts.filter((x) => x.includes("автоповтор после сбоя окружения")).length, 1);
  assert.ok(r.texts.some((x) => x.startsWith("возвращена в new: сбой окружения")));
});

test("Jev: не доделал, не уверен или нет Jev — как раньше", async (t) => {
  for (const jev of [fakeJev("partial_progress", 0.95).client, fakeJev("needs_owner", 0.6).client, undefined]) {
    const r = await run(t, jev, "делаю…");
    assert.equal(r.task.status, "hold");
    assert.equal(r.task.hold_reason, "w1 завершился, не закрыв задачу");
  }
  const r = await run(t, fakeJev("forgot_to_close", 0.9).client, "готово");
  assert.equal(r.task.hold_reason, "w1 завершился, не закрыв задачу");
  assert.ok(r.texts.includes("w1 вышел, не закрыв задачу: работа выглядит сделанной (оценка Jev, уверенность 90%)"));
});
