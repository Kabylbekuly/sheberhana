import { test } from "node:test";
import assert from "node:assert/strict";
import { STALL_CASES_KEEP } from "@sheberhana/shared";
import type { StallSnapshot } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { addStall, listStalls } from "../src/db/stall-journal.ts";

function snap(route = "/api/x"): StallSnapshot {
  return {
    active_requests: [{ method: "GET", route, running_ms: 1234.5 }],
    recent_handlers: [{ method: "POST", route: "/api/y", ms: 12 }],
    queries: [{ sql: "SELECT 1", ms: 3.5, at: 1000 }],
    checks: { full: { running: 1, waiting: 2, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 } },
    runners: [{ project_id: 1, name: "auto-1", task_id: null, idle: true }],
  };
}

test("миграция создаёт таблицу и индекс на пустой базе", () => {
  const db = openDb(":memory:");
  const cols = db.prepare("PRAGMA table_info(service_stalls)").all().map((c) => String(c.name));
  assert.deepEqual(cols, ["id", "at", "ms", "snapshot", "cause"]);
  const idx = db.prepare("PRAGMA index_list(service_stalls)").all().map((i) => String(i.name));
  assert.ok(idx.includes("idx_service_stalls_at"));
  db.close();
});

test("запись и чтение возвращают снимок и причину", () => {
  const db = openDb(":memory:");
  const id = addStall(db, { at: 5000, ms: 2500, snapshot: snap(), cause: "тяжёлый запрос" });
  const list = listStalls(db, 10_000, 6000);
  assert.deepEqual(list, [{ id, at: 5000, ms: 2500, snapshot: snap(), cause: "тяжёлый запрос" }]);
  db.close();
});

test("свежие первыми, независимо от порядка записи", () => {
  const db = openDb(":memory:");
  addStall(db, { at: 3000, ms: 1, snapshot: snap(), cause: "b" });
  addStall(db, { at: 1000, ms: 1, snapshot: snap(), cause: "a" });
  addStall(db, { at: 2000, ms: 1, snapshot: snap(), cause: "c" });
  assert.deepEqual(listStalls(db, 100_000, 4000).map((s) => s.cause), ["b", "c", "a"]);
  db.close();
});

test("фильтр по давности: граница включается, старее отсекается", () => {
  const db = openDb(":memory:");
  addStall(db, { at: 1000, ms: 1, snapshot: snap(), cause: "old" });
  addStall(db, { at: 9000, ms: 1, snapshot: snap(), cause: "edge" });
  addStall(db, { at: 9500, ms: 1, snapshot: snap(), cause: "new" });
  assert.deepEqual(listStalls(db, 1000, 10_000).map((s) => s.cause), ["new", "edge"]);
  assert.deepEqual(listStalls(db, 499, 10_000).map((s) => s.cause), []);
  assert.deepEqual(listStalls(db, 500, 10_000).map((s) => s.cause), ["new"]);
  db.close();
});

test("журнал не растёт выше STALL_CASES_KEEP, уходят самые старые", () => {
  const db = openDb(":memory:");
  const extra = 5;
  for (let i = 0; i < STALL_CASES_KEEP + extra; i++) {
    addStall(db, { at: 1000 + i, ms: 1, snapshot: snap(), cause: `c${i}` });
  }
  const count = Number((db.prepare("SELECT COUNT(*) AS n FROM service_stalls").get() as { n: number }).n);
  assert.equal(count, STALL_CASES_KEEP);
  const list = listStalls(db, 1_000_000, 5000);
  assert.equal(list.length, STALL_CASES_KEEP);
  assert.equal(list[0]!.cause, `c${STALL_CASES_KEEP + extra - 1}`);
  assert.equal(list[list.length - 1]!.cause, `c${extra}`);
  db.close();
});

test("битая строка (не JSON и не по схеме) не ломает чтение", () => {
  const db = openDb(":memory:");
  addStall(db, { at: 1000, ms: 1, snapshot: snap(), cause: "ok1" });
  db.prepare("INSERT INTO service_stalls (at, ms, snapshot, cause) VALUES (?, ?, ?, ?)").run(1500, 1, "{не json", "bad1");
  db.prepare("INSERT INTO service_stalls (at, ms, snapshot, cause) VALUES (?, ?, ?, ?)").run(1600, 1, '{"queries":1}', "bad2");
  addStall(db, { at: 2000, ms: 1, snapshot: snap(), cause: "ok2" });
  assert.deepEqual(listStalls(db, 100_000, 3000).map((s) => s.cause), ["ok2", "ok1"]);
  db.close();
});
