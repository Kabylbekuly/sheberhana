import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCheck } from "../src/runner/check.ts";
import {
  FULL_CHECK_LOAD_FACTOR,
  acquireCheckSlot,
  checkLoad,
  checkSlotStats,
  defaultCheckSlots,
  machineCores,
} from "../src/runner/check-slots.ts";
import { openDb } from "../src/db/index.ts";
import { getCheckSlots, setSetting } from "../src/db/settings.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheber-slots-"));
}

test("checkSlotStats без настройки использует число доступных ядер", () => {
  const cores = os.availableParallelism();
  assert.deepEqual(checkSlotStats(), {
    full: { running: 0, waiting: 0, limit: Math.max(2, Math.floor(cores / 5)) },
    fast: { running: 0, waiting: 0, limit: Math.max(4, Math.floor(cores / 2)) },
    running: 0,
    waiting: 0,
  });
});

// проверка пишет «start» при старте и «end» при конце в общий журнал; по нему считаем одновременность
function trackedCommand(log: string): string {
  return `echo s >> ${log}; sleep 0.3; echo e >> ${log}`;
}

function maxConcurrent(log: string): number {
  let cur = 0;
  let max = 0;
  for (const l of fs.readFileSync(log, "utf8").trim().split("\n")) {
    cur += l === "s" ? 1 : -1;
    max = Math.max(max, cur);
  }
  return max;
}

test("5 одновременных runCheck при check_slots = 2: не больше двух разом, все завершаются", async (t) => {
  // загрузка машины низкая — иначе под чужими тестами вторая полная ждала бы и одновременных было бы меньше двух
  t.mock.method(checkLoad, "load1", () => 0);
  const log = path.join(tmp(), "log");
  const queued: number[] = [];
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      runCheck(tmp(), trackedCommand(log), { limit: () => 2, onQueued: (n) => queued.push(n) }),
    ),
  );
  assert.ok(results.every((r) => r.ok));
  assert.equal(maxConcurrent(log), 2);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 10);
  assert.deepEqual(queued, [2, 3, 4]);
  assert.deepEqual(checkSlotStats((k) => (k === "fast" ? 4 : 2)), {
    full: { running: 0, waiting: 0, limit: 2 },
    fast: { running: 0, waiting: 0, limit: 4 },
    running: 0,
    waiting: 0,
  });
});

test("таймаут считается с начала самой проверки, а не с очереди", async () => {
  const log = path.join(tmp(), "log");
  const first = runCheck(tmp(), "sleep 0.6", { limit: () => 1 });
  const second = runCheck(tmp(), trackedCommand(log), { limit: () => 1, timeoutMs: 500 });
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
});

test("быстрые проверки не стоят в очереди за полными", async () => {
  const slow = runCheck(tmp(), "sleep 0.5", { limit: () => 1 });
  let queued = false;
  const t0 = Date.now();
  const fast = await runCheck(tmp(), "true", { kind: "fast", limit: () => 4, onQueued: () => (queued = true) });
  assert.equal(fast.ok, true);
  assert.equal(queued, false);
  assert.ok(Date.now() - t0 < 400);
  await slow;
});

test("отмена в очереди выводит проверку из очереди", async () => {
  const running = runCheck(tmp(), "sleep 0.4", { limit: () => 1 });
  const ac = new AbortController();
  const waiting = runCheck(tmp(), "true", { limit: () => 1, signal: ac.signal });
  const busy = checkSlotStats(() => 1);
  assert.deepEqual(busy.full, { running: 1, waiting: 1, limit: 1 });
  assert.equal(busy.waiting, 1);
  ac.abort();
  const r = await waiting;
  assert.equal(r.ok, false);
  assert.equal(r.output, "проверка прервана");
  await running;
  const idle = checkSlotStats();
  assert.equal(idle.running, 0);
  assert.equal(idle.waiting, 0);
});

test("настройки check_slots и fast_check_slots: умолчания 2 и 4 на малой машине, неверное значение — умолчание", () => {
  const db = openDb(":memory:");
  assert.equal(getCheckSlots(db, "full", 4), 2);
  assert.equal(getCheckSlots(db, "fast", 4), 4);
  setSetting(db, "check_slots", "3");
  setSetting(db, "fast_check_slots", "0");
  assert.equal(getCheckSlots(db, "full", 4), 3);
  assert.equal(getCheckSlots(db, "fast", 4), 4);
});

test("слоты по числу ядер: полных max(2, cores/5), быстрых max(4, cores/2); настройка перекрывает", () => {
  assert.equal(defaultCheckSlots("full", 1), 2);
  assert.equal(defaultCheckSlots("fast", 1), 4);
  assert.equal(defaultCheckSlots("full", 12), 2);
  assert.equal(defaultCheckSlots("fast", 12), 6);
  assert.equal(defaultCheckSlots("full", 32), 6);
  assert.equal(defaultCheckSlots("fast", 32), 16);
  const db = openDb(":memory:");
  assert.equal(getCheckSlots(db, "full", 32), 6);
  assert.equal(getCheckSlots(db, "fast", 12), 6);
  // без числа ядер — по ядрам этой машины
  assert.equal(getCheckSlots(db, "fast"), defaultCheckSlots("fast", machineCores()));
  setSetting(db, "check_slots", "1");
  setSetting(db, "fast_check_slots", "3");
  assert.equal(getCheckSlots(db, "full", 32), 1);
  assert.equal(getCheckSlots(db, "fast", 32), 3);
});

// ---------- загрузка процессора и слот полной проверки ----------

test("высокая загрузка без идущих полных: первая полная получает слот сразу — очередь не стоит", async (t) => {
  t.mock.method(checkLoad, "cores", () => 12);
  t.mock.method(checkLoad, "load1", () => 40);
  let queued = false;
  const first = await acquireCheckSlot("full", () => 2, { onQueued: () => (queued = true) });
  t.after(() => first.release());
  assert.equal(queued, false);
  assert.deepEqual(checkSlotStats(() => 2).full, { running: 1, waiting: 0, limit: 2 });
  first.release();
  assert.equal(checkSlotStats(() => 2).full.running, 0);
});

test("загрузка ≥ cores × 1.25 и полная уже идёт: вторая ждёт, хотя слот по лимиту свободен; ниже порога — нет", async (t) => {
  assert.equal(FULL_CHECK_LOAD_FACTOR, 1.25);
  t.mock.method(checkLoad, "cores", () => 12);
  let load = 15; // ровно 12 × 1.25 — уже держит
  t.mock.method(checkLoad, "load1", () => load);
  const first = await acquireCheckSlot("full", () => 2);
  const ahead: number[] = [];
  let granted = false;
  const second = acquireCheckSlot("full", () => 2, { onQueued: (n) => ahead.push(n) }).then((x) => {
    granted = true;
    return x;
  });
  t.after(async () => {
    first.release();
    (await second).release();
  });
  assert.deepEqual(ahead, [1]);
  assert.deepEqual(checkSlotStats(() => 2).full, { running: 1, waiting: 1, limit: 2 });
  // быстрые проверки загрузка не держит
  let fastQueued = false;
  const fast = await acquireCheckSlot("fast", () => 4, { onQueued: () => (fastQueued = true) });
  assert.equal(fastQueued, false);
  fast.release();
  await new Promise((r) => setImmediate(r));
  assert.equal(granted, false);
  // идущая полная закончилась — ждущая получает слот при любой загрузке
  load = 40;
  first.release();
  const ticket = await second;
  assert.equal(granted, true);
  assert.deepEqual(checkSlotStats(() => 2).full, { running: 1, waiting: 0, limit: 2 });
  // ниже порога вторая полная идёт рядом с первой без очереди
  load = 14.9;
  let queued = false;
  const third = await acquireCheckSlot("full", () => 2, { onQueued: () => (queued = true) });
  assert.equal(queued, false);
  assert.equal(checkSlotStats(() => 2).full.running, 2);
  third.release();
  ticket.release();
  assert.equal(checkSlotStats(() => 2).full.running, 0);
});
