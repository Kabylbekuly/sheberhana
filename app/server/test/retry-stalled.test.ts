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
import { setLimitHit } from "../src/db/quota.ts";
import { nowSecond } from "../src/core/time.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { insertModel } from "../src/db/agents.ts";
import { firstUsableEngine, retryEngineOrder } from "../src/runner/pick-agent.ts";

// Исполнитель вышел, не закрыв задачу: первый раз — повтор на другом движке, второй подряд — пауза.

const ID = "SPR-1-A-QUIT";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-retry-")));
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
  const opts = (engines: Record<string, EngineAdapter>, extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "fake",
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
  return { repo, db, pid, board, opts, texts };
}

/** Движок, который запоминает задания и «выходит, не закрыв задачу»; на ping отвечает. */
function quitting(prompts: string[], onRun?: () => void): EngineAdapter {
  return {
    name: "quit",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        prompts.push(fs.readFileSync(job.taskFile!, "utf8"));
        onRun?.();
      }
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("первый выход без закрытия: new на другом движке с заметкой, видной новому исполнителю", async (t) => {
  const s = await setup(t);
  const ac = new AbortController();
  const prompts: string[] = [];
  // на втором движке исполнитель видит задание и останавливает цикл
  const second = quitting(prompts, () => ac.abort());
  await runWorker(s.opts({ fake: createFakeAdapter({ delayMs: 5 }), second }, { signal: ac.signal, engine: "fake" }));
  const task = getTask(s.db, s.pid, ID)!;
  // остановка на втором запуске вернула задачу в new — именно на втором движке
  assert.equal(task.engine, "second");
  assert.equal(task.status, "new");
  assert.equal(task.hold_reason ?? "", "");
  const note = s.texts().find((x) => x.startsWith("повтор на second (запасная цепочка: звено 2 из 2, попытка 1 из 1): прошлый запуск fake вышел, не закрыв задачу; в рабочей копии "));
  assert.ok(note, s.texts().join("\n"));
  assert.match(note, /изменённых файлов — проверь их, доделай и закрой$/);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes("повтор на second"), "заметка есть в файле задачи");
  assert.ok(!s.texts().some((x) => x.startsWith("HOLD:")), "паузы не было");
});

test("второй подряд выход без закрытия — пауза с прежней фразой", async (t) => {
  const s = await setup(t);
  const prompts: string[] = [];
  const r = await runWorker(s.opts({ fake: createFakeAdapter({ delayMs: 5 }), second: quitting(prompts) }));
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /w1 завершился, не закрыв задачу/);
  assert.equal(task.engine, "second");
  assert.equal(prompts.length, 1, "повтор ровно один");
  assert.equal(s.texts().filter((x) => x.startsWith("повтор на ")).length, 1);
});

test("другого движка нет — пауза сразу: «других движков нет»", async (t) => {
  const s = await setup(t);
  await runWorker(s.opts({ fake: createFakeAdapter({ delayMs: 5 }) }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "w1 завершился, не закрыв задачу");
  assert.ok(s.texts().includes("повтор невозможен: других движков нет (запасная цепочка исчерпана)"));
  assert.ok(!s.texts().some((x) => x.startsWith("повтор на ")));
});

test("движок с лимитом или без ответа на ping не подходит", async (t) => {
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
  await runWorker(s.opts({ fake: createFakeAdapter({ delayMs: 5 }), limited: quitting([]), silent }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.ok(s.texts().includes("повтор невозможен: других движков нет (запасная цепочка исчерпана)"));
});

test("паузу поставил сам агент — повтора нет", async (t) => {
  const s = await setup(t);
  const holder: EngineAdapter = {
    name: "holder",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) await job.session.hold("не могу: нужен ответ");
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "h" };
      yield { type: "end", exit_code: 0 };
    },
  };
  await runWorker(s.opts({ fake: holder, second: quitting([]) }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /не могу: нужен ответ/);
  assert.ok(!s.texts().some((x) => x.startsWith("повтор на ")));
});

test("retryEngineOrder и firstUsableEngine: без текущего, по порядку, первый годный", async () => {
  assert.deepEqual(retryEngineOrder("a", ["a", "b", "c"], []), ["b", "c"]);
  assert.deepEqual(retryEngineOrder("zzz", ["a"], []), ["a"]);
  assert.equal(await firstUsableEngine(["b", "c"], async (e) => e === "c"), "c");
  assert.equal(await firstUsableEngine(["b"], async () => false), null);
});

const NO_PRICE = { price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 } as const;

test("повтор на другой движок сбрасывает модель, которой у него нет, и пишет об этом", async (t) => {
  const s = await setup(t);
  s.board.update(s.pid, ID, { model: "claude-opus-5-5" });
  const ac = new AbortController();
  await runWorker(s.opts({ fake: createFakeAdapter({ delayMs: 5 }), second: quitting([], () => ac.abort()) }, { signal: ac.signal }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.engine, "second");
  assert.equal(task.model ?? null, null);
  assert.ok(
    s.texts().some((x) => x.startsWith("повтор на second (запасная цепочка: звено 2 из 2, попытка 1 из 1): ") && x.endsWith("; модель claude-opus-5-5 не для second — сброшена")),
    s.texts().join("\n"),
  );
});

test("повтор на движок, где модель есть, модель сохраняет", async (t) => {
  const s = await setup(t);
  insertModel(s.db, { provider: "second", model_id: "m-2", connection: "cli", ...NO_PRICE });
  s.board.update(s.pid, ID, { model: "m-2" });
  const ac = new AbortController();
  await runWorker(s.opts({ fake: createFakeAdapter({ delayMs: 5 }), second: quitting([], () => ac.abort()) }, { signal: ac.signal }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.engine, "second");
  assert.equal(task.model, "m-2");
  assert.ok(!s.texts().some((x) => x.includes("сброшена")));
});
