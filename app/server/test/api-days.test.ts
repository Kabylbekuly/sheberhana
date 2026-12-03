import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, CreateProjectSchema, CreateTaskSchema, DayListSchema, DayReportSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowMinute } from "../src/core/time.ts";
import { buildApp } from "../src/api/app.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };
const DAY = "2026-11-25";
const guards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/sheber-days-alpha" }), `${DAY} 09:00`);
  const empty = insertProject(db, CreateProjectSchema.parse({ name: "empty", path: "/tmp/sheber-days-empty" }), `${DAY} 09:00`);
  const app = buildApp({ db, token: TOKEN, version: "1.0.0" });
  t.after(async () => {
    await app.close();
  });
  let clock = `${DAY} 10:00`;
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (s: string) => {
    clock = s;
  };
  const get = (url: string, headers: Record<string, string> = auth) => app.inject({ method: "GET", url, headers });
  return { db, app, board, p, empty, at, get };
}

test("дни: 401 без токена", async (t) => {
  const s = await setup(t);
  for (const url of [`/api/projects/${s.p.id}/days`, `/api/projects/${s.p.id}/days/${DAY}`]) {
    assert.equal((await s.get(url, {})).statusCode, 401, url);
  }
});

test("GET …/days: от новых к старым с done, merged, cost_usd; пустой проект — []", async (t) => {
  const s = await setup(t);
  const { board, p, at, db } = s;
  at("2026-11-24 10:00");
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-OLD", title: "Старая", scope: ["old/"] }));
  at(`${DAY} 10:00`);
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "А", scope: ["a/"] }));
  board.take(p.id, "SPR-1-SERVER-A", "dev-1");
  await board.done(p.id, "SPR-1-SERVER-A", { force: true, review: false, guards });
  board.markMerged(p.id, "SPR-1-SERVER-A", "abc", "main");
  const r = insertRun(db, { project_id: p.id, task_id: null, agent: "dev-1", role: "worker", engine: "claude", started: `${DAY} 11:00:00` });
  finishRun(db, r.id, { finished: `${DAY} 11:01:00`, status: "ok", exit_code: 0, seconds: 60 });
  insertUsage(db, { run_id: r.id, status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 1.5, model: "m" });

  const res = await s.get(`/api/projects/${p.id}/days`);
  assert.equal(res.statusCode, 200);
  const days = DayListSchema.parse(res.json());
  assert.deepEqual(days, [
    { date: DAY, done: 1, merged: 1, cost_usd: 1.5 },
    { date: "2026-11-24", done: 0, merged: 0, cost_usd: 0 },
  ]);

  const one = await s.get(`/api/projects/${p.id}/days?limit=1`);
  assert.deepEqual(one.json().map((d: { date: string }) => d.date), [DAY]);

  const e = await s.get(`/api/projects/${s.empty.id}/days`);
  assert.equal(e.statusCode, 200);
  assert.deepEqual(e.json(), []);
});

test("GET …/days: limit вне 1…365 — 400", async (t) => {
  const s = await setup(t);
  for (const q of ["0", "366", "abc", "1.5", "-1"]) {
    const res = await s.get(`/api/projects/${s.p.id}/days?limit=${q}`);
    assert.equal(res.statusCode, 400, q);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "bad_request");
  }
  assert.equal((await s.get(`/api/projects/${s.p.id}/days?limit=365`)).statusCode, 200);
});

test("GET …/days/:date: отчёт дня; плана у прошлого дня нет", async (t) => {
  const s = await setup(t);
  const { board, p, at } = s;
  at(`${DAY} 10:00`);
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "А", scope: ["a/"] }));
  board.take(p.id, "SPR-1-SERVER-A", "dev-1");
  at(`${DAY} 11:00`);
  board.hold(p.id, "SPR-1-SERVER-A", "вопрос", "owner");

  const res = await s.get(`/api/projects/${p.id}/days/${DAY}`);
  assert.equal(res.statusCode, 200);
  const r = DayReportSchema.parse(res.json());
  assert.equal(r.date, DAY);
  assert.deepEqual(r.created.map((x) => x.id), ["SPR-1-SERVER-A"]);
  assert.deepEqual(r.held.map((x) => [x.id, x.reason, x.kind]), [["SPR-1-SERVER-A", "вопрос", "hold_owner"]]);
  assert.equal(r.plan, null);
});

test("GET …/days/:date: сегодня — с планом", async (t) => {
  const s = await setup(t);
  const today = nowMinute().slice(0, 10);
  s.at(nowMinute());
  s.board.create(s.p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "А", scope: ["a/"] }));
  const res = await s.get(`/api/projects/${s.p.id}/days/${today}`);
  assert.equal(res.statusCode, 200);
  const r = DayReportSchema.parse(res.json());
  assert.ok(r.plan);
  assert.deepEqual(r.plan!.ready.map((x) => x.id), ["SPR-1-SERVER-A"]);
});

test("GET …/days/:date: неверная дата — 400, чужой pid — 404", async (t) => {
  const s = await setup(t);
  for (const d of ["2026-13-45", "2026-02-30", "2026-1-01", "today", "2026-11-25x"]) {
    const res = await s.get(`/api/projects/${s.p.id}/days/${d}`);
    assert.equal(res.statusCode, 400, d);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "bad_request");
  }
  for (const url of ["/api/projects/999/days", `/api/projects/999/days/${DAY}`, "/api/projects/abc/days"]) {
    const res = await s.get(url);
    assert.equal(res.statusCode, 404, url);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "not_found");
  }
});
