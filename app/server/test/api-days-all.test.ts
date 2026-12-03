import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AllDayListSchema,
  AllDayReportSchema,
  ApiErrorSchema,
  CreateProjectSchema,
  CreateTaskSchema,
  DayReportSchema,
} from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowMinute } from "../src/core/time.ts";
import { buildApp } from "../src/api/app.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };
const PAST = "2026-01-15";
const guards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const db = openDb(":memory:");
  const mkProject = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/sheber-days-all-${name}` }), `${PAST} 09:00`);
  const alpha = mkProject("alpha");
  const beta = mkProject("beta");
  const gone = mkProject("gone");
  const app = buildApp({ db, token: TOKEN, version: "1.0.0" });
  t.after(async () => {
    await app.close();
  });
  let clock = `${PAST} 10:00`;
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (s: string) => {
    clock = s;
  };
  const mk = (pid: number, id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`${id}/`] }));
  const run = (pid: number, started: string, agent: string, cost: number) => {
    const r = insertRun(db, { project_id: pid, task_id: null, agent, role: "worker", engine: "claude", model: "m", started });
    finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 1 });
    insertUsage(db, { run_id: r.id, status: "ok", turns: 1, input: 10, output: 0, cache_read: 0, cache_write: 0, cost_usd: cost, model: "m" });
  };

  // прошлый день: только alpha закрыла задачу; отключённый проект тоже работал
  at(`${PAST} 10:00`);
  mk(alpha.id, "SPR-1-SERVER-OLD");
  board.take(alpha.id, "SPR-1-SERVER-OLD", "dev-1");
  await board.done(alpha.id, "SPR-1-SERVER-OLD", { force: true, review: false, guards });
  mk(gone.id, "SPR-1-SERVER-GONE");
  run(gone.id, `${PAST} 11:00:00`, "dev-1", 50);

  // сегодня: у обоих проектов план и расход; у отключённого — тоже
  const now = nowMinute();
  const today = now.slice(0, 10);
  at(now);
  mk(alpha.id, "SPR-2-SERVER-A");
  mk(beta.id, "SPR-2-SERVER-B");
  board.take(beta.id, "SPR-2-SERVER-B", "dev-2");
  mk(gone.id, "SPR-2-SERVER-GONE");
  run(alpha.id, `${today} 00:00:01`, "dev-1", 0.5);
  run(beta.id, `${today} 00:00:02`, "dev-1", 0.25);
  run(beta.id, `${today} 00:00:03`, "dev-2", 1);
  run(gone.id, `${today} 00:00:04`, "dev-1", 50);
  updateProject(db, gone.id, { archived: true });

  const get = (url: string, headers: Record<string, string> = auth) => app.inject({ method: "GET", url, headers });
  return { alpha, beta, gone, today, get };
}

test("общие дни: 401 без токена", async (t) => {
  const s = await setup(t);
  for (const url of ["/api/days", `/api/days/${PAST}`]) {
    assert.equal((await s.get(url, {})).statusCode, 401, url);
  }
});

test("GET /api/days/<сегодня>: оба плана, итоги — сумма по проектам, отчёты как у проектов", async (t) => {
  const s = await setup(t);
  const res = await s.get(`/api/days/${s.today}`);
  assert.equal(res.statusCode, 200);
  const r = AllDayReportSchema.parse(res.json());
  assert.equal(r.today, true);
  assert.deepEqual(r.projects.map((p) => [p.project_id, p.project_name]), [
    [s.alpha.id, "alpha"],
    [s.beta.id, "beta"],
  ]);
  assert.deepEqual(r.projects[0]!.report.plan!.ready.map((x) => x.id), ["SPR-2-SERVER-A"]);
  assert.deepEqual(r.projects[1]!.report.plan!.in_work.map((x) => x.id), ["SPR-2-SERVER-B"]);

  for (const p of r.projects) {
    const own = DayReportSchema.parse((await s.get(`/api/projects/${p.project_id}/days/${s.today}`)).json());
    assert.deepEqual(p.report, own);
  }
  const sum = (f: (x: (typeof r.projects)[number]["report"]) => number) => r.projects.reduce((n, p) => n + f(p.report), 0);
  assert.equal(r.totals.done, sum((x) => x.done.length));
  assert.equal(r.totals.merged, sum((x) => x.merged.length));
  assert.equal(r.totals.bounced, sum((x) => x.bounced.length));
  assert.equal(r.totals.usage.runs, sum((x) => x.usage.runs));
  assert.equal(r.totals.usage.tokens, sum((x) => x.usage.tokens));
  assert.equal(r.totals.usage.cost_usd, sum((x) => x.usage.cost_usd));
  assert.equal(r.totals.usage.runs, 3);
  assert.equal(r.totals.usage.cost_usd, 1.75);
  assert.deepEqual(r.totals.usage.by_agent, [
    { key: "dev-2", runs: 1, tokens: 10, cost_usd: 1 },
    { key: "dev-1", runs: 2, tokens: 20, cost_usd: 0.75 },
  ]);
  assert.deepEqual(r.totals.usage.by_model, [{ key: "m", runs: 3, tokens: 30, cost_usd: 1.75 }]);
});

test("GET /api/days/<прошлая дата>: только проекты с событиями, plan — null; отключённый не учитывается", async (t) => {
  const s = await setup(t);
  const res = await s.get(`/api/days/${PAST}`);
  assert.equal(res.statusCode, 200);
  const r = AllDayReportSchema.parse(res.json());
  assert.equal(r.today, false);
  assert.deepEqual(r.projects.map((p) => p.project_id), [s.alpha.id]);
  assert.equal(r.projects[0]!.report.plan, null);
  assert.deepEqual(r.projects[0]!.report.done.map((x) => x.id), ["SPR-1-SERVER-OLD"]);
  assert.equal(r.totals.done, 1);
  assert.equal(r.totals.usage.cost_usd, 0);
});

test("GET /api/days: дни по неотключённым проектам, limit", async (t) => {
  const s = await setup(t);
  const res = await s.get("/api/days");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(AllDayListSchema.parse(res.json()), [
    { date: s.today, done: 0, merged: 0, cost_usd: 1.75, projects: 2 },
    { date: PAST, done: 1, merged: 0, cost_usd: 0, projects: 1 },
  ]);
  const one = await s.get("/api/days?limit=1");
  assert.deepEqual(one.json().map((d: { date: string }) => d.date), [s.today]);
});

test("общие дни: неверная дата и limit — 400 с тем же текстом, что у проектных", async (t) => {
  const s = await setup(t);
  for (const q of ["0", "366", "abc", "1.5", "-1"]) {
    const all = await s.get(`/api/days?limit=${q}`);
    const own = await s.get(`/api/projects/${s.alpha.id}/days?limit=${q}`);
    assert.equal(all.statusCode, 400, q);
    assert.deepEqual(ApiErrorSchema.parse(all.json()), ApiErrorSchema.parse(own.json()), q);
  }
  for (const d of ["2026-13-45", "2026-02-30", "2026-1-01", "today", "2026-11-25x"]) {
    const all = await s.get(`/api/days/${d}`);
    const own = await s.get(`/api/projects/${s.alpha.id}/days/${d}`);
    assert.equal(all.statusCode, 400, d);
    assert.equal(ApiErrorSchema.parse(all.json()).error, "bad_request");
    assert.deepEqual(all.json(), own.json(), d);
  }
  assert.equal((await s.get("/api/days?limit=365")).statusCode, 200);
});
