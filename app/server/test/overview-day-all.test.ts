import { test } from "node:test";
import assert from "node:assert/strict";
import { AllDayListSchema, AllDayReportSchema, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { dayReport, listDays } from "../src/overview/day.ts";
import { allDayReport, listAllDays } from "../src/overview/day-all.ts";

const PREV = "2026-11-24";
const DAY = "2026-11-25";
const TODAY = "2026-11-26";
const NOW = `${TODAY} 12:00`;

const guards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };

function run(db: DatabaseSync, projectId: number, started: string, agent: string, model: string, cost: number, tokens: number) {
  const r = insertRun(db, { project_id: projectId, task_id: null, agent, role: "worker", engine: "claude", model, started });
  finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 10 });
  insertUsage(db, { run_id: r.id, status: "ok", turns: 1, model, input: tokens, output: 0, cache_read: 0, cache_write: 0, cost_usd: cost });
}

async function setup() {
  const db = openDb(":memory:");
  const mkProject = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/sheber-all-${name}` }), `${PREV} 09:00`);
  const alpha = mkProject("alpha");
  const beta = mkProject("beta");
  const gone = mkProject("gone");
  const idle = mkProject("idle");
  let clock = `${PREV} 10:00`;
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (t: string) => {
    clock = t;
  };
  const mk = (pid: number, id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`${id}/`], ...extra }));
  const close = (pid: number, id: string) => board.done(pid, id, { force: true, review: false, guards });

  // PREV: alpha закрыла задачу; отключённый проект тоже что-то делал
  at(`${PREV} 10:00`);
  mk(alpha.id, "SPR-1-SERVER-OLD");
  board.take(alpha.id, "SPR-1-SERVER-OLD", "dev-1");
  await close(alpha.id, "SPR-1-SERVER-OLD");
  mk(gone.id, "SPR-1-SERVER-GONE");
  run(db, gone.id, `${PREV} 11:00:00`, "dev-1", "claude-opus-5-5", 100, 1000);

  // DAY: alpha — закрыта и влита; beta — та же задача по номеру закрыта, возвращена и на паузе
  at(`${DAY} 09:00`);
  mk(alpha.id, "SPR-1-SERVER-A");
  mk(beta.id, "SPR-1-SERVER-A");
  board.take(alpha.id, "SPR-1-SERVER-A", "dev-1");
  board.take(beta.id, "SPR-1-SERVER-A", "dev-1");
  at(`${DAY} 10:00`);
  await close(alpha.id, "SPR-1-SERVER-A");
  await close(beta.id, "SPR-1-SERVER-A");
  at(`${DAY} 11:00`);
  board.markMerged(alpha.id, "SPR-1-SERVER-A", "abc", "main");
  board.bounce(beta.id, "SPR-1-SERVER-A", "конфликт", "main");
  at(`${DAY} 12:00`);
  board.take(beta.id, "SPR-1-SERVER-A", "dev-2");
  board.hold(beta.id, "SPR-1-SERVER-A", "нужен ответ владельца");
  run(db, alpha.id, `${DAY} 10:00:00`, "dev-1", "claude-opus-5-5", 0.5, 100);
  run(db, alpha.id, `${DAY} 11:00:00`, "dev-2", "claude-sonnet-5-5", 0.25, 50);
  run(db, beta.id, `${DAY} 10:00:00`, "dev-1", "claude-opus-5-5", 1, 10);
  at(`${DAY} 13:00`);
  board.take(gone.id, "SPR-1-SERVER-GONE", "dev-1");
  run(db, gone.id, `${DAY} 13:00:00`, "dev-1", "claude-opus-5-5", 100, 1000);

  // TODAY: у alpha новая задача, у beta — только пауза со вчера (план есть, событий нет)
  at(`${TODAY} 09:00`);
  mk(alpha.id, "SPR-2-SERVER-NEXT");
  mk(gone.id, "SPR-2-SERVER-GONE");

  updateProject(db, gone.id, { archived: true });
  return { db, alpha, beta, gone, idle, board, mk, at };
}

test("allDayReport: прошлый день — проекты с событиями, без плана; отчёты как у проекта, итоги — суммы", async () => {
  const { db, alpha, beta } = await setup();
  const r = AllDayReportSchema.parse(allDayReport(db, DAY, NOW));
  assert.equal(r.date, DAY);
  assert.equal(r.today, false);
  assert.deepEqual(
    r.projects.map((p) => [p.project_id, p.project_name]),
    [
      [alpha.id, "alpha"],
      [beta.id, "beta"],
    ],
  );
  assert.deepEqual(r.projects[0]!.report, dayReport(db, alpha.id, DAY, NOW));
  assert.deepEqual(r.projects[1]!.report, dayReport(db, beta.id, DAY, NOW));
  for (const p of r.projects) assert.equal(p.report.plan, null);

  assert.equal(r.totals.done, 2);
  assert.equal(r.totals.merged, 1);
  assert.equal(r.totals.bounced, 1);
  assert.equal(r.totals.usage.runs, 3);
  assert.equal(r.totals.usage.tokens, 160);
  assert.equal(r.totals.usage.cost_usd, 1.75);
  assert.deepEqual(r.totals.usage.by_agent, [
    { key: "dev-1", runs: 2, tokens: 110, cost_usd: 1.5 },
    { key: "dev-2", runs: 1, tokens: 50, cost_usd: 0.25 },
  ]);
  assert.deepEqual(r.totals.usage.by_model, [
    { key: "claude-opus-5-5", runs: 2, tokens: 110, cost_usd: 1.5 },
    { key: "claude-sonnet-5-5", runs: 1, tokens: 50, cost_usd: 0.25 },
  ]);
});

test("allDayReport: в день только одного проекта — только он; отключённый не учитывается", async () => {
  const { db, alpha } = await setup();
  const r = allDayReport(db, PREV, NOW);
  assert.deepEqual(r.projects.map((p) => p.project_id), [alpha.id]);
  assert.equal(r.totals.done, 1);
  assert.equal(r.totals.usage.cost_usd, 0);
  assert.deepEqual(r.totals.usage.by_agent, []);

  const empty = allDayReport(db, "2026-01-01", NOW);
  assert.deepEqual(empty.projects, []);
  assert.deepEqual(empty.totals, {
    done: 0,
    merged: 0,
    bounced: 0,
    usage: { tokens: 0, cost_usd: 0, runs: 0, by_agent: [], by_model: [] },
  });
});

test("allDayReport: сегодня — все проекты с планом, даже без событий; без плана и событий — нет", async () => {
  const { db, alpha, beta } = await setup();
  const r = allDayReport(db, TODAY, NOW);
  assert.equal(r.today, true);
  assert.deepEqual(r.projects.map((p) => p.project_id), [alpha.id, beta.id]);
  assert.deepEqual(r.projects[0]!.report, dayReport(db, alpha.id, TODAY, NOW));
  assert.deepEqual(r.projects[1]!.report, dayReport(db, beta.id, TODAY, NOW));
  assert.deepEqual(r.projects[0]!.report.plan!.ready.map((t) => t.id), ["SPR-2-SERVER-NEXT"]);
  assert.deepEqual(r.projects[1]!.report.plan!.waiting_owner, [
    { id: "SPR-1-SERVER-A", title: "Задача SPR-1-SERVER-A", area: "SERVER", owner: "dev-2", reason: "нужен ответ владельца", kind: "hold" },
  ]);
  assert.deepEqual(r.projects[1]!.report.created, []);
  assert.equal(r.totals.done, 0);
});

test("allDayReport и listAllDays: число запросов не зависит от числа задач", async () => {
  const { db, alpha, beta, mk, at, board } = await setup();
  let prepared = 0;
  const orig = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    prepared++;
    return orig(sql);
  }) as typeof db.prepare;
  const count = (fn: () => unknown) => {
    prepared = 0;
    fn();
    return prepared;
  };
  const before = [count(() => allDayReport(db, TODAY, NOW)), count(() => allDayReport(db, DAY, NOW)), count(() => listAllDays(db, 30))];
  db.prepare = orig;

  at(`${TODAY} 10:00`);
  for (let i = 0; i < 5; i++) {
    for (const pid of [alpha.id, beta.id]) {
      mk(pid, `SPR-3-SERVER-T${i}`);
      board.take(pid, `SPR-3-SERVER-T${i}`, "dev-1");
      board.hold(pid, `SPR-3-SERVER-T${i}`, "вопрос");
    }
  }
  db.prepare = ((sql: string) => {
    prepared++;
    return orig(sql);
  }) as typeof db.prepare;
  const after = [count(() => allDayReport(db, TODAY, NOW)), count(() => allDayReport(db, DAY, NOW)), count(() => listAllDays(db, 30))];
  db.prepare = orig;
  assert.deepEqual(after, before);
  assert.ok(before[0]! <= 8, `запросов: ${before[0]}`);
});

test("listAllDays: суммы по неотключённым проектам и число проектов, от новых к старым", async () => {
  const { db, alpha, beta } = await setup();
  const days = AllDayListSchema.parse(listAllDays(db, 30));
  assert.deepEqual(days, [
    { date: TODAY, done: 0, merged: 0, cost_usd: 0, projects: 1 },
    { date: DAY, done: 2, merged: 1, cost_usd: 1.75, projects: 2 },
    { date: PREV, done: 1, merged: 0, cost_usd: 0, projects: 1 },
  ]);
  // суммы совпадают с проектными списками
  const a = listDays(db, alpha.id, 30);
  const b = listDays(db, beta.id, 30);
  for (const d of days) {
    const pa = a.find((x) => x.date === d.date);
    const pb = b.find((x) => x.date === d.date);
    assert.equal(d.done, (pa?.done ?? 0) + (pb?.done ?? 0), d.date);
    assert.equal(d.merged, (pa?.merged ?? 0) + (pb?.merged ?? 0), d.date);
    assert.equal(d.cost_usd, (pa?.cost_usd ?? 0) + (pb?.cost_usd ?? 0), d.date);
  }
  assert.deepEqual(listAllDays(db, 1).map((d) => d.date), [TODAY]);
});
