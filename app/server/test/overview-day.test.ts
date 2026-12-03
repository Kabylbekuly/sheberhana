import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema, DayListSchema, DayReportSchema } from "@sheberhana/shared";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { bounceReason, dayReport, listDays } from "../src/overview/day.ts";

const PREV = "2026-11-24";
const DAY = "2026-11-25";
const TODAY = "2026-11-26";
const NOW = `${TODAY} 12:00`;

const guards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };

function run(
  db: DatabaseSync,
  projectId: number,
  started: string,
  agent: string,
  model: string | undefined,
  usage?: { input: number; output: number; cache_read: number; cache_write: number; cost_usd: number; model?: string },
) {
  const r = insertRun(db, {
    project_id: projectId,
    task_id: null,
    agent,
    role: "worker",
    engine: "claude",
    ...(model ? { model } : {}),
    started,
  });
  if (usage) {
    finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 10 });
    insertUsage(db, { run_id: r.id, status: "ok", turns: 1, model: usage.model ?? model ?? "", ...usage });
  }
  return r;
}

async function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha" }), `${PREV} 09:00`);
  const other = insertProject(db, CreateProjectSchema.parse({ name: "beta", path: "/tmp/beta" }), `${PREV} 09:00`);
  let clock = `${PREV} 10:00`;
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (t: string) => {
    clock = t;
  };
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(p.id, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`${id}/`], ...extra }));
  const close = (id: string) => board.done(p.id, id, { force: true, review: false, guards });

  // соседний день до: закрыта и расход
  at(`${PREV} 10:00`);
  mk("SPR-1-SERVER-OLD");
  board.take(p.id, "SPR-1-SERVER-OLD", "dev-1");
  at(`${PREV} 23:59`);
  await close("SPR-1-SERVER-OLD");
  run(db, p.id, `${PREV} 23:59:59`, "dev-1", "claude-opus-5-5", { input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 9 });

  // день: A закрыта и влита, B закрыта, не влилась, закрыта снова, C на паузе
  at(`${DAY} 00:00`);
  mk("SPR-1-SERVER-A");
  mk("SPR-1-WEB-B");
  mk("SPR-1-SERVER-C");
  at(`${DAY} 09:00`);
  board.take(p.id, "SPR-1-SERVER-A", "dev-1");
  board.take(p.id, "SPR-1-WEB-B", "dev-2");
  board.take(p.id, "SPR-1-SERVER-C", "dev-3");
  at(`${DAY} 10:00`);
  await close("SPR-1-SERVER-A");
  await close("SPR-1-WEB-B");
  at(`${DAY} 11:00`);
  board.markMerged(p.id, "SPR-1-SERVER-A", "abc123", "main");
  board.bounce(p.id, "SPR-1-WEB-B", "конфликт в app.ts", "main");
  at(`${DAY} 12:00`);
  board.take(p.id, "SPR-1-WEB-B", "dev-2");
  at(`${DAY} 13:00`);
  await close("SPR-1-WEB-B");
  at(`${DAY} 14:00`);
  board.hold(p.id, "SPR-1-SERVER-C", "нужен ответ владельца");

  run(db, p.id, `${DAY} 00:00:00`, "dev-1", "claude-opus-5-5", { input: 100, output: 50, cache_read: 10, cache_write: 5, cost_usd: 0.5 });
  run(db, p.id, `${DAY} 10:30:00`, "dev-2", "claude-sonnet-5-5", { input: 150, output: 40, cache_read: 0, cache_write: 10, cost_usd: 0.25 });
  run(db, p.id, `${DAY} 23:59:59`, "dev-1", "claude-sonnet-5-5", { input: 10, output: 10, cache_read: 0, cache_write: 0, cost_usd: 0.05 });
  // ещё идёт: без расхода, но запуск
  run(db, p.id, `${DAY} 15:00:00`, "dev-3", "claude-haiku-5-5");
  // чужой проект в тот же день
  run(db, other.id, `${DAY} 10:00:00`, "dev-1", "claude-opus-5-5", { input: 5, output: 5, cache_read: 0, cache_write: 0, cost_usd: 7 });

  // соседний день после: события не должны попасть в DAY
  at(`${TODAY} 00:00`);
  mk("SPR-2-SERVER-READY1", { priority: "P1" });
  mk("SPR-2-SERVER-READY2", { priority: "P2" });
  mk("SPR-2-SERVER-READY0", { priority: "P2" });
  mk("SPR-2-WEB-WAIT", { priority: "P0", depends_on: ["SPR-1-WEB-B"] });
  return { db, p, other, board };
}

test("сводка дня: закрытые, влитые, возвраты, паузы, созданные; соседние дни не попадают", async () => {
  const { db, p } = await setup();
  const r = dayReport(db, p.id, DAY, NOW);
  assert.doesNotThrow(() => DayReportSchema.parse(r));
  assert.equal(r.date, DAY);
  assert.deepEqual(
    r.done.map((t) => [t.id, t.merged, t.time]),
    [
      ["SPR-1-SERVER-A", true, `${DAY} 10:00`],
      ["SPR-1-WEB-B", false, `${DAY} 13:00`],
    ],
  );
  assert.deepEqual(r.merged.map((t) => t.id), ["SPR-1-SERVER-A"]);
  assert.deepEqual(
    r.bounced.map((t) => [t.id, t.reason]),
    [["SPR-1-WEB-B", "конфликт в app.ts"]],
  );
  assert.deepEqual(
    r.held.map((t) => [t.id, t.reason, t.kind]),
    [["SPR-1-SERVER-C", "нужен ответ владельца", "hold"]],
  );
  assert.deepEqual(r.created.map((t) => t.id), ["SPR-1-SERVER-A", "SPR-1-WEB-B", "SPR-1-SERVER-C"]);
  const b = r.done.find((t) => t.id === "SPR-1-WEB-B")!;
  assert.equal(b.title, "Задача SPR-1-WEB-B");
  assert.equal(b.area, "WEB");
  assert.equal(b.owner, "dev-2");
  assert.equal(r.plan, null);
});

test("сводка дня: задача, закрытая дважды, в done один раз", async () => {
  const { db, p } = await setup();
  const r = dayReport(db, p.id, DAY, NOW);
  assert.equal(r.done.filter((t) => t.id === "SPR-1-WEB-B").length, 1);
  assert.equal(new Set(r.done.map((t) => t.id)).size, r.done.length);
});

test("расход дня: сумма запусков, начатых в этот день; by_agent и by_model сходятся", async () => {
  const { db, p } = await setup();
  const u = dayReport(db, p.id, DAY, NOW).usage;
  assert.equal(u.runs, 4);
  assert.equal(u.tokens, 165 + 200 + 20);
  assert.ok(Math.abs(u.cost_usd - 0.8) < 1e-9);
  for (const rows of [u.by_agent, u.by_model]) {
    assert.equal(rows.reduce((s, r) => s + r.tokens, 0), u.tokens);
    assert.equal(rows.reduce((s, r) => s + r.runs, 0), u.runs);
    assert.ok(Math.abs(rows.reduce((s, r) => s + r.cost_usd, 0) - u.cost_usd) < 1e-9);
  }
  assert.deepEqual(
    u.by_agent.map((r) => [r.key, r.runs, r.tokens]),
    [
      ["dev-1", 2, 185],
      ["dev-2", 1, 200],
      ["dev-3", 1, 0],
    ],
  );
  assert.deepEqual(
    u.by_model.map((r) => [r.key, r.runs, r.tokens]),
    [
      ["claude-opus-5-5", 1, 165],
      ["claude-sonnet-5-5", 2, 220],
      ["claude-haiku-5-5", 1, 0],
    ],
  );
  const prev = dayReport(db, p.id, PREV, NOW).usage;
  assert.equal(prev.runs, 1);
  assert.equal(prev.cost_usd, 9);
});

test("план на сегодня: в работе, готовые по порядку, заблокированные с причиной, ждут владельца", async () => {
  const { db, p } = await setup();
  const r = dayReport(db, p.id, TODAY, NOW);
  assert.ok(r.plan);
  const plan = r.plan!;
  assert.deepEqual(plan.ready.map((t) => t.id), ["SPR-2-SERVER-READY1", "SPR-2-SERVER-READY0", "SPR-2-SERVER-READY2"]);
  assert.deepEqual(plan.blocked.map((t) => t.id), ["SPR-2-WEB-WAIT"]);
  assert.match(plan.blocked[0]!.reason, /ждёт слияния SPR-1-WEB-B/);
  assert.deepEqual(
    plan.waiting_owner.map((t) => [t.id, t.reason, t.kind]),
    [["SPR-1-SERVER-C", "нужен ответ владельца", "hold"]],
  );
  assert.deepEqual(plan.in_work, []);
  // события сегодня: только созданные сегодня задачи
  assert.deepEqual(r.done, []);
  assert.deepEqual(r.created.map((t) => t.id), [
    "SPR-2-SERVER-READY1",
    "SPR-2-SERVER-READY2",
    "SPR-2-SERVER-READY0",
    "SPR-2-WEB-WAIT",
  ]);
  // вчера плана нет
  assert.equal(dayReport(db, p.id, DAY, NOW).plan, null);
});

test("план: взятая задача — в работе, а не в готовых", async () => {
  const { db, p, board } = await setup();
  board.take(p.id, "SPR-2-SERVER-READY1", "dev-1");
  const plan = dayReport(db, p.id, TODAY, NOW).plan!;
  assert.deepEqual(plan.in_work.map((t) => [t.id, t.owner]), [["SPR-2-SERVER-READY1", "dev-1"]]);
  assert.deepEqual(plan.ready.map((t) => t.id), ["SPR-2-SERVER-READY0", "SPR-2-SERVER-READY2"]);
});

test("список дней: от новых к старым, закрытые, влитые и расход; лимит; пустой проект", async () => {
  const { db, p, other } = await setup();
  const days = listDays(db, p.id, 30);
  assert.doesNotThrow(() => DayListSchema.parse(days));
  assert.deepEqual(
    days.map((d) => [d.date, d.done, d.merged, Math.round(d.cost_usd * 100) / 100]),
    [
      [TODAY, 0, 0, 0],
      [DAY, 2, 1, 0.8],
      [PREV, 1, 0, 9],
    ],
  );
  assert.deepEqual(listDays(db, p.id, 1).map((d) => d.date), [TODAY]);
  // в чужом проекте — только запуск, без событий
  assert.deepEqual(listDays(db, other.id, 30), [{ date: DAY, done: 0, merged: 0, cost_usd: 7 }]);

  const empty = insertProject(db, CreateProjectSchema.parse({ name: "empty", path: "/tmp/empty" }), `${PREV} 09:00`);
  assert.deepEqual(listDays(db, empty.id, 30), []);
});

test("bounceReason: текст причины без служебной приписки", () => {
  assert.equal(
    bounceReason("СЛИЯНИЕ НЕ ПРОШЛО: конфликт. Задача возвращена в new. Исполнителю: влей main"),
    "конфликт",
  );
  assert.equal(bounceReason("что-то другое"), "что-то другое");
});
