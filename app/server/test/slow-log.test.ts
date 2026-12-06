import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerSlowLog } from "../src/api/slow-log.ts";

// Журнал помех № 15: медленные ответы и остановки сервиса видны в журнале службы.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("медленный ответ — в журнал шаблоном маршрута без параметров адреса; быстрый и поток событий — нет", async (t) => {
  const lines: string[] = [];
  const app = Fastify();
  t.after(() => app.close());
  registerSlowLog(app, { log: (l) => lines.push(l), slowMs: 30, everyMs: 60_000 });
  app.get("/api/slow/:id", async () => {
    await sleep(50);
    return { ok: true };
  });
  app.get("/api/fast", async () => ({ ok: true }));
  app.get("/api/events", async () => {
    await sleep(50);
    return { ok: true };
  });
  app.get("/api/stream", async (_req, reply) => {
    await sleep(50);
    return reply.type("text/event-stream").send("data: 1\n\n");
  });
  await app.inject({ method: "GET", url: "/api/slow/7?token=секрет" });
  await app.inject({ method: "GET", url: "/api/fast" });
  await app.inject({ method: "GET", url: "/api/events" });
  await app.inject({ method: "GET", url: "/api/stream" });
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /^медленный ответ: GET \/api\/slow\/:id — \d+ мс \(код 200\)$/);
  assert.doesNotMatch(lines[0]!, /секрет|\/7/);
});

test("остановка цикла событий дольше порога — в журнал; без остановок — тихо; после close — таймер снят", async (t) => {
  const lines: string[] = [];
  const app = Fastify();
  registerSlowLog(app, { log: (l) => lines.push(l), slowMs: 80, everyMs: 150 });
  await app.ready();
  t.after(() => app.close());
  await sleep(400);
  assert.deepEqual(lines, [], "простой без остановок");
  const until = Date.now() + 150;
  while (Date.now() < until) {
    // синхронная работа держит цикл событий
  }
  await sleep(400);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /^сервис стоял \d+ мс/);
  await app.close();
  const until2 = Date.now() + 150;
  while (Date.now() < until2) {
    // после close журнал молчит
  }
  await sleep(300);
  assert.equal(lines.length, 1);
});
