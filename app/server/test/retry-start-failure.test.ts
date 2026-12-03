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
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { insertModel } from "../src/db/agents.ts";
import { listAttention } from "../src/overview/attention.ts";

// Движок не стартовал: задача уходит на другой движок, исполнитель работает дальше;
// второй сбой подряд — пауза «сбой исполнителя»; три сбоя подряд на разных задачах — остановка исполнителя.

const ID = "SPR-1-A-ONE";

async function setup(t: { after: (fn: () => void) => void }, ids: string[] = [ID]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-startfail-")));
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
  for (const id of ids) board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const lines: string[] = [];
  const opts = (engines: Record<string, EngineAdapter>, extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "broken",
    engines,
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  const texts = (id = ID) => listEvents(db, pid, id).map((e) => e.text);
  return { db, pid, board, opts, texts, lines };
}

const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };

/** Движок, который не стартует (код 3, без usage); на ping отвечает. */
function broken(name: string, error = "движок упал", onRun?: () => void): EngineAdapter {
  return {
    name,
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      onRun?.();
      yield { type: "end", exit_code: 3, error };
    },
  };
}

/** Движок, который запускается, но выходит, не закрыв задачу. */
function quitting(name: string): EngineAdapter {
  return {
    name,
    async *run(): AsyncGenerator<EngineEvent> {
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("сбой старта: new на другом движке с заметкой, исполнитель не останавливается", async (t) => {
  const s = await setup(t);
  const ac = new AbortController();
  // на втором движке останавливаем цикл — задача вернётся в new именно на нём
  const r = await runWorker(s.opts({ broken: broken("broken"), second: quitting("second") }, { signal: ac.signal }));
  assert.notEqual(r.reason.startsWith("ОШИБКА ЗАПУСКА"), true, r.reason);
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.engine, "second");
  assert.ok(s.texts().includes("повтор на second (запасная цепочка: звено 2 из 2, попытка 1 из 1): движок broken не запустился (код 3): движок упал"),s.texts().join("\n"));
  // после повтора на втором движке задача вышла без закрытия: это второй подряд сбой — пауза по выходу
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /завершился, не закрыв задачу/);
});

test("после первого сбоя исполнитель берёт следующую задачу", async (t) => {
  const s = await setup(t, [ID, "SPR-1-A-TWO"]);
  const seen: string[] = [];
  const ac = new AbortController();
  const second: EngineAdapter = {
    name: "second",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        seen.push(job.taskId);
        ac.abort();
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  await runWorker(s.opts({ broken: broken("broken"), second }, { signal: ac.signal }));
  // ONE ушла с broken на second; исполнитель жив и сразу взял её же на втором движке (или TWO)
  assert.equal(getTask(s.db, s.pid, ID)!.engine, "second");
  assert.ok(seen.length >= 1);
});

test("второй подряд сбой — пауза с причиной «движок X не запустился (код N)» и пункт stalled", async (t) => {
  const s = await setup(t);
  // сначала не стартует broken, затем и second
  const r = await runWorker(s.opts({ broken: broken("broken"), second: broken("second", "нет входа") }));
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "движок second не запустился (код 3): нет входа");
  assert.equal(s.texts().filter((x) => x.startsWith("повтор на ")).length, 1);
  const { items } = listAttention(s.db, { runners: [] });
  const item = items.find((i) => i.task_id === ID)!;
  assert.equal(item.kind, "stalled");
  assert.match(item.text, /^движок second не запустился \(код 3\)/);
});

test("сбой старта после выхода без закрытия — тоже второй подряд: пауза", async (t) => {
  const s = await setup(t);
  await runWorker(s.opts({ broken: quitting("broken"), second: broken("second") }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /^движок second не запустился \(код 3\)/);
  assert.equal(s.texts().filter((x) => x.startsWith("повтор на ")).length, 1);
});

test("выход без закрытия после сбоя старта — пауза по выходу", async (t) => {
  const s = await setup(t);
  await runWorker(s.opts({ broken: broken("broken"), second: quitting("second") }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "hold");
  assert.match(task.hold_reason ?? "", /завершился, не закрыв задачу/);
});

test("пункта «Ждёт меня» после первого сбоя нет", async (t) => {
  const s = await setup(t);
  const ac = new AbortController();
  await runWorker(s.opts({ broken: broken("broken"), second: broken("second", "x", () => ac.abort()) }, { signal: ac.signal }));
  // остановка на втором запуске вернула задачу в new: пауз нет
  assert.equal(getTask(s.db, s.pid, ID)!.status, "new");
  assert.equal(listAttention(s.db, { runners: [] }).items.find((i) => i.task_id === ID), undefined);
});

test("другого движка нет — new с текстом сбоя, заметка «других движков нет», исполнитель остановлен, следующая в new", async (t) => {
  const s = await setup(t, [ID, "SPR-1-A-TWO"]);
  const r = await runWorker(s.opts({ broken: broken("broken") }));
  assert.equal(r.reason, `ОШИБКА ЗАПУСКА: broken не стартовал (код 3). ${ID} возвращена в new. Останавливаюсь.`);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")!.status, "new");
  assert.ok(s.texts().includes("повтор невозможен: других движков нет (запасная цепочка исчерпана)"), s.texts().join("\n"));
  assert.ok(s.texts().some((x) => x.includes("возвращена в new: движок broken не запустился (код 3)")), s.texts().join("\n"));
  assert.ok(!s.texts().some((x) => x.includes("повтор на ")));
  assert.equal(listAttention(s.db, { runners: [] }).items.find((i) => i.task_id === ID), undefined);
});

test("три сбоя подряд на разных задачах — исполнитель остановлен, остальные не тронуты", async (t) => {
  const ids = ["SPR-1-A-T1", "SPR-1-A-T2", "SPR-1-A-T3", "SPR-1-A-T4"];
  const s = await setup(t, ids);
  const r = await runWorker(s.opts({ broken: broken("broken"), second: broken("second") }));
  assert.match(r.reason, /^ОШИБКА ЗАПУСКА: \w+ не стартовал 3 раза подряд/);
  const statuses = ids.map((id) => getTask(s.db, s.pid, id)!.status);
  assert.equal(statuses.filter((x) => x === "hold").length, 1, statuses.join());
  assert.equal(statuses.filter((x) => x === "new").length, 3, statuses.join());
});

test("удачный старт между сбоями обнуляет счёт", async (t) => {
  const ids = ["SPR-1-A-T1", "SPR-1-A-T2", "SPR-1-A-T3", "SPR-1-A-T4"];
  const s = await setup(t, ids);
  let n = 0;
  const flaky = (name: string): EngineAdapter => ({
    name,
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null && (++n < 3 || (n > 3 && n < 6))) {
        yield { type: "end", exit_code: 3, error: "упал" };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  });
  const r = await runWorker(s.opts({ broken: flaky("broken"), second: flaky("second") }));
  assert.equal(r.reason, "задач больше нет, выхожу");
});

test("лимит движка при другом годном движке: переход по цепочке с причиной лимита, не сбой старта", async (t) => {
  const s = await setup(t);
  const limited: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield { type: "end", exit_code: 1, error: "usage limit reached" };
    },
  };
  await runWorker(s.opts({ claude: limited, second: quitting("second") }, { engine: "claude" }));
  const notes = s.texts().filter((x) => x.startsWith("повтор на "));
  assert.match(notes[0]!, /^повтор на second \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): лимит движка claude исчерпан до /);
  assert.ok(!s.texts().some((x) => x.includes("не запустился")), s.texts().join("\n"));
  assert.equal(getTask(s.db, s.pid, ID)!.engine, "second");
});

test("лимит единственного движка уходит в deferForLimit: без повтора и без паузы", async (t) => {
  const s = await setup(t);
  const limited: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield { type: "end", exit_code: 1, error: "usage limit reached" };
    },
  };
  await runWorker(s.opts({ claude: limited }, { engine: "claude" }));
  const task = getTask(s.db, s.pid, ID)!;
  assert.equal(task.status, "new");
  assert.equal(task.engine ?? "", "");
  assert.ok(!s.texts().some((x) => x.startsWith("повтор на ")));
  assert.ok(s.lines.some((l) => l.includes("беру другие задачи")), s.lines.join("\n"));
});

test("сбой старта: повтор на другой движок сбрасывает чужую модель, своя остаётся", async (t) => {
  const s = await setup(t);
  s.board.update(s.pid, ID, { model: "claude-opus-5-5" });
  await runWorker(s.opts({ broken: broken("broken"), second: quitting("second") }));
  assert.equal(getTask(s.db, s.pid, ID)!.engine, "second");
  assert.equal(getTask(s.db, s.pid, ID)!.model ?? null, null);
  assert.ok(
    s.texts().includes("повтор на second (запасная цепочка: звено 2 из 2, попытка 1 из 1): движок broken не запустился (код 3): движок упал; модель claude-opus-5-5 не для second — сброшена"),
    s.texts().join("\n"),
  );

  const k = await setup(t);
  insertModel(k.db, { provider: "second", model_id: "m-2", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  k.board.update(k.pid, ID, { model: "m-2" });
  await runWorker(k.opts({ broken: broken("broken"), second: quitting("second") }));
  assert.equal(getTask(k.db, k.pid, ID)!.model, "m-2");
});
