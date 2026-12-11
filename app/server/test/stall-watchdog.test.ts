import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { openDb } from "../src/db/index.ts";
import { listStalls } from "../src/db/stall-journal.ts";
import { registerSlowLog } from "../src/api/slow-log.ts";
import { stallProbe } from "../src/stall/probe.ts";

// Сторож остановок: цикл событий стоял дольше порога — случай со снимком в service_stalls.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const spin = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // синхронная работа держит цикл событий
  }
};

async function stallOnce(opts: Parameters<typeof registerSlowLog>[1], t: { after: (f: () => unknown) => void }) {
  const app = Fastify();
  t.after(() => app.close());
  registerSlowLog(app, { slowMs: 80, journalMs: 120, everyMs: 150, ...opts });
  app.get("/api/heavy/:id", async () => {
    spin(250);
    return { ok: true };
  });
  await app.ready();
  await sleep(100); // монитор успевает сделать первый замер
  await app.inject({ method: "GET", url: "/api/heavy/5?token=секрет" });
  await sleep(400);
}

test("остановка выше порога — строка с маршрутом, снимком и причиной", async (t) => {
  stallProbe.reset();
  t.after(() => stallProbe.reset());
  const db = openDb(":memory:");
  t.after(() => db.close());
  const lines: string[] = [];
  await stallOnce({ db, log: (l) => lines.push(l), runners: () => [] }, t);
  const cases = listStalls(db, 60_000, Date.now());
  assert.equal(cases.length, 1, lines.join("\n"));
  const c = cases[0]!;
  assert.ok(c.ms >= 120);
  assert.ok(c.cause.length > 0);
  assert.ok(c.snapshot.recent_handlers.some((h) => h.route === "/api/heavy/:id" && h.ms >= 200));
  assert.ok(!JSON.stringify(c).includes("секрет"));
});

test("остановка короче порога журнала — случая нет, хотя в журнал службы пишется", async (t) => {
  stallProbe.reset();
  t.after(() => stallProbe.reset());
  const db = openDb(":memory:");
  t.after(() => db.close());
  const lines: string[] = [];
  await stallOnce({ db, journalMs: 60_000, log: (l) => lines.push(l) }, t);
  assert.equal(listStalls(db, 60_000, Date.now()).length, 0);
  assert.ok(lines.some((l) => l.startsWith("сервис стоял")));
});

test("без db ничего не пишется и не учитывается", async (t) => {
  stallProbe.reset();
  t.after(() => stallProbe.reset());
  const lines: string[] = [];
  await stallOnce({ log: (l) => lines.push(l) }, t);
  assert.ok(lines.some((l) => l.startsWith("сервис стоял")));
  assert.deepEqual(stallProbe.recentHandlers(), []);
});

test("сбой записи не бросает: строка в журнал службы, сервис жив", async (t) => {
  stallProbe.reset();
  t.after(() => stallProbe.reset());
  const db = openDb(":memory:");
  db.exec("DROP TABLE service_stalls");
  t.after(() => db.close());
  const lines: string[] = [];
  await stallOnce({ db, log: (l) => lines.push(l) }, t);
  assert.ok(lines.some((l) => l.startsWith("журнал остановок: не записан случай")), lines.join("\n"));
});
