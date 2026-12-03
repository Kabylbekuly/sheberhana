import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { KeepAwake } from "../src/runner/keep-awake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";

const T0 = "2026-12-01 10:00";

function setup() {
  const db = openDb(":memory:");
  const p1 = insertProject(db, CreateProjectSchema.parse({ name: "one", path: "/tmp/sheberhana-ex-one" }), T0).id;
  const p2 = insertProject(db, CreateProjectSchema.parse({ name: "two", path: "/tmp/sheberhana-ex-two" }), T0).id;
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  let held = 0;
  const keepAwake: KeepAwake = {
    hold: () => () => undefined,
    during: async (work) => { held++; try { return await work(); } finally { held--; } },
    holds: () => held,
    active: () => false,
    shutdown: () => undefined,
  };
  const queue = createMergeQueue({ db, board, keepAwake });
  return { db, p1, p2, queue, holds: () => held };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

test("exclusive ждёт идущую работу того же проекта и возвращает её результат", async () => {
  const s = setup();
  const gate = deferred();
  const log: string[] = [];
  let firstStarted!: () => void;
  const started = new Promise<void>((r) => (firstStarted = r));
  const first = s.queue.exclusive(s.p1, async () => { log.push("first:start"); firstStarted(); await gate.promise; log.push("first:end"); return 1; });
  const second = s.queue.exclusive(s.p1, async () => { log.push("second"); return "два"; });
  await started;
  // первый держит замок — второй не начался, сколько бы ни крутился цикл событий
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ["first:start"]);
  assert.equal(s.holds(), 1, "работа под замком держит компьютер бодрствующим");
  gate.resolve();
  assert.equal(await first, 1);
  assert.equal(await second, "два");
  assert.deepEqual(log, ["first:start", "first:end", "second"]);
});

test("слияние того же проекта ждёт exclusive (общий замок с очередью слияния)", async () => {
  const s = setup();
  const gate = deferred();
  let released = false;
  let entered!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  const job = s.queue.exclusive(s.p1, async () => { entered(); await gate.promise; released = true; });
  await inside;
  // задачи нет — mergeOne бросит not_found, но только после того, как exclusive отпустит замок
  const merge = s.queue.mergeOne(s.p1, "SPR-1-X-NONE").then(
    () => ({ released, err: "" }),
    (e: Error) => ({ released, err: e.message }),
  );
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  gate.resolve();
  await job;
  const r = await merge;
  assert.equal(r.released, true, "mergeOne завершился раньше, чем exclusive отпустил замок");
  assert.match(r.err, /SPR-1-X-NONE не найдена/);
});

test("exclusive не ждёт работу другого проекта", async () => {
  const s = setup();
  const gate = deferred();
  let entered!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  const blocked = s.queue.exclusive(s.p1, async () => { entered(); await gate.promise; return "p1"; });
  await inside;
  // p1 занят до конца теста; p2 проходит сразу
  assert.equal(await s.queue.exclusive(s.p2, async () => "p2"), "p2");
  gate.resolve();
  assert.equal(await blocked, "p1");
});

test("ошибка в exclusive отдаётся вызывающему и не держит замок", async () => {
  const s = setup();
  await assert.rejects(s.queue.exclusive(s.p1, async () => { throw new Error("сбой релиза"); }), /сбой релиза/);
  assert.equal(await s.queue.exclusive(s.p1, async () => "дальше"), "дальше");
});
