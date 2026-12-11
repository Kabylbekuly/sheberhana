import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { STALL_QUERIES_KEEP, StallSnapshotSchema, type Runner, type StallSnapshot } from "@sheberhana/shared";
import {
  attachRouteTracking,
  createStallProbe,
  STALL_HANDLERS_KEEP,
  STALL_SQL_MAX,
  traceDb,
} from "../src/stall/probe.ts";
import { buildSnapshot, explainCause } from "../src/stall/snapshot.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lane = { running: 0, waiting: 0, limit: 2 };
const emptySnap = (over: Partial<StallSnapshot> = {}): StallSnapshot => ({
  active_requests: [],
  recent_handlers: [],
  queries: [],
  checks: { full: lane, fast: lane },
  runners: [],
  ...over,
});

test("кольцо запросов SQL: последние STALL_QUERIES_KEEP, старые первыми, SQL обрезан до 200", () => {
  const probe = createStallProbe();
  const total = STALL_QUERIES_KEEP + 5;
  for (let i = 0; i < total; i++) probe.recordQuery(`SELECT ${i}`, 0.1 + i, 1000 + i);
  const q = probe.queries();
  assert.equal(q.length, STALL_QUERIES_KEEP);
  assert.equal(q[0]!.sql, "SELECT 5");
  assert.equal(q.at(-1)!.sql, `SELECT ${total - 1}`);
  probe.recordQuery("SELECT   " + "x".repeat(500), 1, 1);
  const last = probe.queries().at(-1)!;
  assert.equal(last.sql.length, STALL_SQL_MAX);
  assert.ok(last.sql.startsWith("SELECT xxx"), last.sql);
});

test("кольцо завершённых запросов HTTP ограничено, активные видны с длительностью", () => {
  const probe = createStallProbe();
  for (let i = 0; i < STALL_HANDLERS_KEEP + 3; i++) {
    probe.startRequest(`r${i}`, "GET", `/api/r${i}`);
    probe.finishRequest(`r${i}`);
  }
  const done = probe.recentHandlers();
  assert.equal(done.length, STALL_HANDLERS_KEEP);
  assert.equal(done[0]!.route, "/api/r3");
  assert.equal(done.at(-1)!.route, `/api/r${STALL_HANDLERS_KEEP + 2}`);
  probe.startRequest("a", "POST", "/api/a/:id", 5_000);
  assert.deepEqual(probe.activeRequests(5_250), [{ method: "POST", route: "/api/a/:id", running_ms: 250 }]);
  probe.finishRequest("нет-такого");
  assert.equal(probe.activeRequests(5_250).length, 1);
  probe.finishRequest("a");
  assert.equal(probe.activeRequests(5_250).length, 0);
  assert.equal(probe.recentHandlers().at(-1)!.route, "/api/a/:id");
});

test("attachRouteTracking: шаблон маршрута без адреса и токена; активный виден во время обработки", async (t) => {
  const probe = createStallProbe();
  const app = Fastify();
  t.after(() => app.close());
  attachRouteTracking(app, probe);
  let during: StallSnapshot["active_requests"] = [];
  app.get("/api/item/:id", async () => {
    await sleep(20);
    during = probe.activeRequests(Date.now());
    return { ok: true };
  });
  const res = await app.inject({ method: "GET", url: "/api/item/42?token=секрет" });
  assert.equal(res.statusCode, 200);
  assert.equal(during.length, 1);
  assert.equal(during[0]!.route, "/api/item/:id");
  assert.equal(probe.activeRequests(Date.now()).length, 0);
  const done = probe.recentHandlers();
  assert.equal(done.length, 1);
  assert.equal(done[0]!.method, "GET");
  assert.equal(done[0]!.route, "/api/item/:id");
  assert.ok(done[0]!.ms >= 15, String(done[0]!.ms));
  assert.doesNotMatch(JSON.stringify([during, done]), /секрет|42/);
  const miss = await app.inject({ method: "GET", url: "/нет?token=секрет" });
  assert.equal(miss.statusCode, 404);
  assert.doesNotMatch(JSON.stringify(probe.recentHandlers()), /секрет|\/нет/);
});

test("traceDb: результаты get/all/run те же, SQL без значений параметров, повторная обёртка не удваивает", () => {
  const probe = createStallProbe();
  const raw = new DatabaseSync(":memory:");
  const plain = new DatabaseSync(":memory:");
  for (const d of [raw, plain]) d.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
  const db = traceDb(raw, probe);
  assert.equal(traceDb(db, probe), db);
  assert.equal(probe.queries().length, 0);
  const ins = db.prepare("INSERT INTO t (name) VALUES (?)");
  const insPlain = plain.prepare("INSERT INTO t (name) VALUES (?)");
  assert.deepEqual(ins.run("секретное-имя"), insPlain.run("секретное-имя"));
  ins.run("второе");
  insPlain.run("второе");
  const sel = db.prepare("SELECT * FROM t WHERE name = ?");
  const selPlain = plain.prepare("SELECT * FROM t WHERE name = ?");
  assert.deepEqual(sel.get("второе"), selPlain.get("второе"));
  assert.deepEqual(db.prepare("SELECT * FROM t ORDER BY id").all(), plain.prepare("SELECT * FROM t ORDER BY id").all());
  assert.equal(sel.get("нет"), undefined);
  db.exec("DELETE FROM t WHERE id > 100");
  // 2 run + 2 get + 1 all + 1 exec: ровно по одной записи на вызов, без дублей
  const q = probe.queries();
  assert.equal(q.length, 6);
  assert.deepEqual(
    q.map((x) => x.sql),
    [
      "INSERT INTO t (name) VALUES (?)",
      "INSERT INTO t (name) VALUES (?)",
      "SELECT * FROM t WHERE name = ?",
      "SELECT * FROM t ORDER BY id",
      "SELECT * FROM t WHERE name = ?",
      "DELETE FROM t WHERE id > 100",
    ],
  );
  assert.doesNotMatch(JSON.stringify(q), /секретное|второе/);
  for (const x of q) assert.ok(x.ms >= 0 && x.at > 0);
});

test("traceDb: ошибка запроса пробрасывается как есть и тоже попадает в учёт", () => {
  const probe = createStallProbe();
  const db = traceDb(new DatabaseSync(":memory:"), probe);
  assert.throws(() => db.exec("SELECT * FROM нет_такой"), /нет_такой/);
  assert.equal(probe.queries().length, 1);
});

test("buildSnapshot: схема StallSnapshot, исполнители и слоты проверок", () => {
  const probe = createStallProbe();
  probe.startRequest("a", "GET", "/api/x", 1_000);
  probe.recordQuery("SELECT 1", 3, 1_100);
  const runner = { project_id: 4, name: "auto-1", task_id: "SPR-1", alive: true, idle: false } as Runner;
  const checks = { full: { running: 1, waiting: 2, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 } };
  const snap = buildSnapshot({ now: 1_400, runners: () => [runner], checks, probe });
  assert.deepEqual(StallSnapshotSchema.parse(snap), snap);
  assert.deepEqual(snap.active_requests, [{ method: "GET", route: "/api/x", running_ms: 400 }]);
  assert.deepEqual(snap.queries, [{ sql: "SELECT 1", ms: 3, at: 1_100 }]);
  assert.deepEqual(snap.runners, [{ project_id: 4, name: "auto-1", task_id: "SPR-1", idle: false }]);
  assert.deepEqual(snap.checks, checks);
});

test("explainCause: маршрут, запрос и «причина не установлена»", () => {
  assert.equal(explainCause(emptySnap()), "причина не установлена");
  const byRoute = emptySnap({
    active_requests: [
      { method: "GET", route: "/api/a", running_ms: 120 },
      { method: "POST", route: "/api/b/:id", running_ms: 900.4 },
    ],
    queries: [{ sql: "SELECT 1", ms: 50, at: 1 }],
  });
  assert.equal(explainCause(byRoute), "Дольше всего шёл маршрут POST /api/b/:id — 900 мс");
  const byQuery = emptySnap({
    active_requests: [{ method: "GET", route: "/api/a", running_ms: 120 }],
    queries: [
      { sql: "SELECT 1", ms: 50, at: 1 },
      { sql: "UPDATE tasks SET x = ?", ms: 2300, at: 2 },
    ],
  });
  assert.equal(explainCause(byQuery), "Дольше всего шёл запрос к базе «UPDATE tasks SET x = ?» — 2300 мс");
  const onlyQuery = emptySnap({ queries: [{ sql: "SELECT 2", ms: 7, at: 1 }] });
  assert.match(explainCause(onlyQuery), /SELECT 2.* 7 мс$/);
});
