import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema, ProjectSummarySchema } from "@sheberhana/shared";
import type { Runner } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { addEvent } from "../src/db/tasks.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { buildSummary } from "../src/overview/summary.ts";

const NOW = new Date(2026, 10, 28, 12, 0, 0);
const DAY = "2026-11-28";

function base() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha" }), "2026-11-01 09:00");
  let clock = "2026-11-01 10:00";
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (t: string) => {
    clock = t;
  };
  return { db, p, board, at };
}

function usage(db: ReturnType<typeof openDb>, projectId: number, started: string, cost: number) {
  const r = insertRun(db, { project_id: projectId, task_id: null, agent: "dev-1", role: "worker", engine: "claude", started });
  finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 10 });
  insertUsage(db, { run_id: r.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "m" });
}

test("сводка пустого проекта: нули, пустые списки и null", () => {
  const { db, p } = base();
  const s = buildSummary(db, p.id, { runners: [], now: NOW });
  assert.doesNotThrow(() => ProjectSummarySchema.parse(s));
  assert.deepEqual(s, {
    waiting: { count: 0, top3: [] },
    live: [],
    stuck: { count: 0, top3: [] },
    plan: null,
    merged_7d: 0,
    cost_today: 0,
    cost_7d: 0,
    estimates_alert: null,
  });
});

test("сводка заполненного проекта: ждёт, живые, застрявшие, план, влитые, расход, тревога оценок", () => {
  const { db, p, board, at } = base();

  // ждёт: четыре паузы — top3 обрезается, count полный
  for (const n of ["A", "B", "C", "D"]) {
    at("2026-11-28 09:00");
    board.create(p.id, CreateTaskSchema.parse({ id: `SPR-1-X-${n}`, title: `Пауза ${n}` }));
    board.take(p.id, `SPR-1-X-${n}`, "dev-1");
    board.hold(p.id, `SPR-1-X-${n}`, "нужен ответ?");
  }
  // застрявшая: в работе со 26 числа, больше 24 часов
  at("2026-11-26 08:00");
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-X-OLD", title: "Давняя" }));
  board.take(p.id, "SPR-1-X-OLD", "dev-2");

  // активный план: 1 из 2 закрыта
  db.prepare(
    `INSERT INTO plans (id, project_id, goal, status, engine, max_turns, created, updated, kind)
     VALUES (1, ?, 'Выпустить 0.2', 'approved', 'claude', 10, '2026-11-20 10:00:00', '2026-11-20 10:00:00', 'tasks')`,
  ).run(p.id);
  at("2026-11-27 10:00");
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-P-ONE", title: "План 1" }));
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-P-TWO", title: "План 2" }));
  db.prepare("UPDATE tasks SET plan_id = 1 WHERE id IN ('SPR-1-P-ONE', 'SPR-1-P-TWO')").run();
  db.prepare("UPDATE tasks SET status = 'done', merged = 'x' WHERE id = 'SPR-1-P-ONE'").run();

  // влитые: одна в окне, одна старше 7 суток
  at("2026-11-27 11:00");
  addEvent(db, p.id, "SPR-1-P-ONE", "2026-11-27 11:00", "sheber", "влита", "merged");
  addEvent(db, p.id, "SPR-1-P-TWO", "2026-11-10 11:00", "sheber", "влита давно", "merged");

  // расход: сегодня 1.5, три дня назад 2, десять дней назад не считается
  usage(db, p.id, `${DAY} 08:00:00`, 1.5);
  usage(db, p.id, "2026-11-25 08:00:00", 2);
  usage(db, p.id, "2026-11-18 08:00:00", 9);

  // оценки: 5 закрытых задач с оценкой 10 мин и фактом 60 мин — в ±30% ни одна
  for (let i = 0; i < 5; i++) {
    const id = `SPR-1-E-${i}`;
    at("2026-11-20 10:00");
    board.create(p.id, CreateTaskSchema.parse({ id, title: `Оценка ${i}`, estimate_min: 10 }));
    db.prepare("UPDATE tasks SET status = 'done', merged = 'x' WHERE project_id = ? AND id = ?").run(p.id, id);
    const r = insertRun(db, { project_id: p.id, task_id: id, agent: "dev-1", role: "worker", engine: "claude", started: "2026-11-20 10:00:00" });
    finishRun(db, r.id, { finished: "2026-11-20 11:00:00", status: "ok", exit_code: 0, seconds: 3600 });
  }

  const runners: Runner[] = [
    { project_id: p.id, name: "dev-1", task_id: "SPR-1-X-OLD", alive: true, idle: false, role: "worker", since: `${DAY} 11:00:00` },
    { project_id: p.id, name: "dev-3", task_id: null, alive: false, idle: true },
    { project_id: p.id + 1, name: "dev-9", task_id: null, alive: true, idle: true },
  ];
  const s = buildSummary(db, p.id, { runners, now: NOW });
  assert.doesNotThrow(() => ProjectSummarySchema.parse(s));

  assert.equal(s.waiting.count, 4);
  assert.equal(s.waiting.top3.length, 3);
  assert.deepEqual(s.live.map((r) => [r.name, r.task_id, r.since]), [["dev-1", "SPR-1-X-OLD", `${DAY} 11:00:00`]]);
  assert.equal(s.stuck.count, 1);
  assert.deepEqual(s.stuck.top3.map((t) => [t.task_id, t.status]), [["SPR-1-X-OLD", "work"]]);
  assert.deepEqual(s.plan, { title: "Выпустить 0.2", done: 1, total: 2 });
  assert.equal(s.merged_7d, 1);
  assert.equal(s.cost_today, 1.5);
  assert.equal(s.cost_7d, 3.5);
  assert.deepEqual(s.estimates_alert, { share_within_30: 0, threshold: 0.5 });
});

test("сводка: без активного плана берётся цель проекта; мало оценок — без тревоги", () => {
  const { db, p, board, at } = base();
  updateProject(db, p.id, { goal: "Дойти до релиза" });
  assert.deepEqual(buildSummary(db, p.id, { runners: [], now: NOW }).plan, { title: "Дойти до релиза", done: 0, total: 0 });
  at("2026-11-20 10:00");
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-E-ONE", title: "Одна", estimate_min: 10 }));
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'SPR-1-E-ONE'").run();
  assert.equal(buildSummary(db, p.id, { runners: [], now: NOW }).estimates_alert, null);
});
