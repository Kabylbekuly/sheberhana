import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AutoplayStateSchema, CreateProjectSchema } from "@sheberhana/shared";
import { registerAutoplay } from "../src/api/autoplay.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { buildApp } from "../src/api/app.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { openDb } from "../src/db/index.ts";
import { autoplayUntilKey, getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { eveningUntil } from "../src/look-around/rules.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function make(opts: { tickMs?: number | null } = {}) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/api-autoplay-a" }), "2026-12-01 09:00").id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "b", path: "/tmp/api-autoplay-b" }), "2026-12-01 09:00").id;
  const app = Fastify();
  registerErrorHandler(app);
  // актёр запроса — заголовок x-actor (как setAuditMeta у входов людей, телефона и агентов)
  app.addHook("onRequest", async (req) => {
    const who = req.headers["x-actor"];
    if (typeof who === "string") setAuditMeta(req, { actor: who });
  });
  const state = { now: new Date("2026-12-10T12:00:00Z") };
  const kicks: number[] = [];
  registerAutoplay(app, { db, now: () => state.now, kickProject: (p) => kicks.push(p) }, { tickMs: opts.tickMs === undefined ? null : opts.tickMs });
  const put = (p: number, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "PUT", url: `/api/projects/${p}/autoplay`, payload: payload as object, headers });
  const get = (p: number | string) => app.inject({ method: "GET", url: `/api/projects/${p}/autoplay` });
  return { db, app, pid, pid2, state, kicks, put, get };
}

test("GET: по умолчанию выключен; нет проекта — 404; не число — 404", async (t) => {
  const s = make();
  t.after(() => s.app.close());
  assert.deepEqual((await s.get(s.pid)).json(), { enabled: false, until: null });
  assert.equal((await s.get(999)).statusCode, 404);
  assert.equal((await s.get("abc")).statusCode, 404);
});

test("PUT: срок с поясом → ISO UTC, ответ по схеме, kickProject после включения", async (t) => {
  const s = make();
  t.after(() => s.app.close());
  const res = await s.put(s.pid, { enabled: true, until: "2026-12-10T22:00:00+05:00" });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(AutoplayStateSchema.parse(res.json()), { enabled: true, until: "2026-12-10T17:00:00Z" });
  assert.deepEqual(s.kicks, [s.pid]);
  assert.deepEqual((await s.get(s.pid)).json(), { enabled: true, until: "2026-12-10T17:00:00Z" });
  assert.equal(getProject(s.db, s.pid)!.auto_start, true);
  // другой проект не задет
  assert.deepEqual((await s.get(s.pid2)).json(), { enabled: false, until: null });
  // перенос срока и бессрочное включение
  assert.equal((await s.put(s.pid, { enabled: true, until: "2026-12-10T18:00:00Z" })).json().until, "2026-12-10T18:00:00Z");
  assert.deepEqual((await s.put(s.pid, { enabled: true })).json(), { enabled: true, until: null });
  // выключение — без kick
  s.kicks.length = 0;
  assert.deepEqual((await s.put(s.pid, { enabled: false })).json(), { enabled: false, until: null });
  assert.deepEqual(s.kicks, []);
});

test("PUT evening: прежний расчёт eveningUntil", async (t) => {
  const s = make();
  t.after(() => s.app.close());
  s.state.now = new Date(2026, 11, 10, 10, 0);
  const res = await s.put(s.pid, { enabled: true, until: "evening" });
  assert.equal(res.json().until, eveningUntil(s.state.now).toISOString().replace(".000Z", "Z"));
});

test("PUT: прошедший срок, голое время, дата без пояса, until при enabled:false, неверные поля — 400 без побочных эффектов", async (t) => {
  const s = make();
  t.after(() => s.app.close());
  await s.put(s.pid, { enabled: true, until: "2026-12-10T20:00:00Z" });
  s.kicks.length = 0;
  const bad: unknown[] = [
    { enabled: true, until: "2026-12-10T11:00:00Z" },
    { enabled: true, until: "2026-12-10T12:00:00Z" },
    { enabled: true, until: "22:00" },
    { enabled: true, until: "2026-12-10T22:00:00" },
    { enabled: true, until: "2026-12-10" },
    { enabled: false, until: "2026-12-10T22:00:00Z" },
    { until: "2026-12-10T22:00:00Z" },
    { enabled: "yes" },
    {},
    null,
  ];
  for (const body of bad) {
    const res = await s.put(s.pid, body);
    assert.equal(res.statusCode, 400, JSON.stringify(body) + res.body);
  }
  assert.deepEqual((await s.get(s.pid)).json(), { enabled: true, until: "2026-12-10T20:00:00Z" });
  assert.deepEqual(s.kicks, []);
  assert.equal((await s.put(999, { enabled: true })).statusCode, 404);
});

test("PUT: права — владелец и MCP да; человек со своим входом, телефон и агент — 403 без изменений", async (t) => {
  const s = make();
  t.after(() => s.app.close());
  for (const actor of ["user:2", "owner@phone", "agent:auto-1"]) {
    const res = await s.put(s.pid, { enabled: true }, { "x-actor": actor });
    assert.equal(res.statusCode, 403, `${actor}: ${res.body}`);
  }
  assert.equal(getProject(s.db, s.pid)!.auto_start, false);
  assert.deepEqual(s.kicks, []);
  assert.equal((await s.put(s.pid, { enabled: true })).statusCode, 200, "владелец");
});

test("таймер: после срока выключает не позднее следующего тика; перенос срока и два проекта", async (t) => {
  const s = make({ tickMs: 10 });
  t.after(() => s.app.close());
  await s.put(s.pid, { enabled: true, until: "2026-12-10T14:00:00Z" });
  await s.put(s.pid2, { enabled: true, until: "2026-12-10T16:00:00Z" });
  await wait(40);
  assert.equal(getProject(s.db, s.pid)!.auto_start, true, "до срока включён");
  // перенос срока вперёд до тика
  await s.put(s.pid, { enabled: true, until: "2026-12-10T15:00:00Z" });
  s.state.now = new Date("2026-12-10T14:30:00Z");
  await wait(40);
  assert.equal(getProject(s.db, s.pid)!.auto_start, true, "перенесённый срок не сработал");
  s.state.now = new Date("2026-12-10T15:00:00Z");
  await wait(40);
  assert.equal(getProject(s.db, s.pid)!.auto_start, false);
  assert.equal(getSetting(s.db, autoplayUntilKey(s.pid)), undefined);
  assert.equal(getProject(s.db, s.pid2)!.auto_start, true);
});

test("таймер при старте снимает уже просроченный срок и снимается на onClose", async () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/api-autoplay-t" }), "2026-12-01 09:00").id;
  updateProject(db, pid, { auto_start: true });
  setSetting(db, autoplayUntilKey(pid), "2026-12-10T10:00:00Z");
  const app = Fastify();
  let now = new Date("2026-12-10T12:00:00Z");
  registerAutoplay(app, { db, now: () => now }, { tickMs: 10 });
  assert.equal(getProject(db, pid)!.auto_start, false, "просроченный срок снят сразу");
  await app.close();
  updateProject(db, pid, { auto_start: true });
  setSetting(db, autoplayUntilKey(pid), "2026-12-10T10:00:00Z");
  now = new Date("2026-12-11T12:00:00Z");
  await wait(50);
  assert.equal(getProject(db, pid)!.auto_start, true, "после закрытия таймер не работает");
});

test("buildApp: маршрут подключён автоматически; владелец по токену меняет, без токена — 401; старый PATCH очищает срок", async (t) => {
  const token = "k".repeat(64);
  const db = openDb(":memory:");
  const app = buildApp({ db, token, version: "1.0.0" });
  t.after(() => app.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/api-autoplay-full" }), "2026-12-01 09:00").id;
  const h = { authorization: `Bearer ${token}` };
  assert.equal((await app.inject({ method: "GET", url: `/api/projects/${pid}/autoplay` })).statusCode, 401);
  const until = new Date(Math.floor((Date.now() + 3600_000) / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const res = await app.inject({ method: "PUT", url: `/api/projects/${pid}/autoplay`, headers: h, payload: { enabled: true, until } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().until, until);
  assert.equal(getProject(db, pid)!.auto_start, true);
  const patch = await app.inject({ method: "PATCH", url: `/api/projects/${pid}`, headers: h, payload: { auto_start: true } });
  assert.equal(patch.statusCode, 200, patch.body);
  assert.deepEqual((await app.inject({ method: "GET", url: `/api/projects/${pid}/autoplay`, headers: h })).json(), { enabled: true, until: null });
});
