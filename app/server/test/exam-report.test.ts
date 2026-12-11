import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, ModelAreaReportSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertExam, listExamItems, updateExamItem } from "../src/db/exams.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerExamReport } from "../src/api/exam-report.ts";
import { buildModelAreaReport } from "../src/routing/exam-report.ts";

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-exam-report" }), "2026-12-01 10:00").id;
  return { db, pid };
}

type Db = ReturnType<typeof setup>["db"];

function task(db: Db, pid: number, id: string, area: string, returns: number, status = "done") {
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, returns, created, updated)
     VALUES (?, ?, ?, 1, ?, 'P1', ?, ?, ?, '2026-12-01 10:00', '2026-12-01 10:00')`,
  ).run(pid, id, id, area, status, `task/${id}`, returns);
}

/** Запуск с ценой и секундами работы: working на секунду work, потом finished. */
function run(db: Db, pid: number, taskId: string, model: string, cost: number, work: number, opts: { role?: string; usageModel?: string } = {}) {
  const res = db
    .prepare(
      `INSERT INTO runs (project_id, task_id, agent, role, engine, model, started, finished, status)
       VALUES (?, ?, 'auto-1', ?, 'claude', ?, '2026-12-02 10:00:00', ?, 'done')`,
    )
    .run(pid, taskId, opts.role ?? "worker", model, `2026-12-02 10:${String(work).padStart(2, "0")}:00`);
  const id = Number(res.lastInsertRowid);
  db.prepare("INSERT INTO usage (run_id, status, cost_usd, model) VALUES (?, 'ok', ?, ?)").run(id, cost, opts.usageModel ?? "");
  db.prepare("INSERT INTO agent_transitions (run_id, state, at) VALUES (?, 'working', '2026-12-02 10:00:00')").run(id);
  db.prepare("INSERT INTO agent_transitions (run_id, state, at) VALUES (?, 'finished', ?)").run(id, `2026-12-02 10:00:${String(work).padStart(2, "0")}`);
  return id;
}

function exam(db: Db, pid: number, model: string, area: string) {
  const e = insertExam(db, {
    project_id: pid, engine: "claude", model, size: 2, complexity: null, budget_usd: 5, started: "2026-12-01 10:00:00", area,
    items: [
      { task_id: `${area}-1`, title: "a", complexity: "easy", merged: "abc1", area },
      { task_id: `${area}-2`, title: "b", complexity: "easy", merged: "abc2", area },
    ],
  });
  const [a, b] = listExamItems(db, e.id);
  updateExamItem(db, a!.id, { status: "done", passed: true, cost_usd: 0.1, seconds: 10, file_match: 1 });
  updateExamItem(db, b!.id, { status: "done", passed: false, cost_usd: 0.2, seconds: 21, file_match: 0.5 });
}

test("отчёт: пустой проект — пустой список", () => {
  const { db, pid } = setup();
  assert.deepEqual(buildModelAreaReport(db, pid), []);
});

test("отчёт: две области и две модели, экзамен и факт сходятся по ключу", () => {
  const { db, pid } = setup();
  exam(db, pid, "opus", "WEB");
  exam(db, pid, "sonnet", "SERVER");
  task(db, pid, "T-1", "WEB", 1);
  task(db, pid, "T-2", "WEB", 2);
  run(db, pid, "T-1", "opus", 0.1, 30);
  run(db, pid, "T-1", "opus", 0.2, 15); // второй запуск той же задачи: задача одна, цена и секунды складываются
  run(db, pid, "T-2", "opus", 0.3, 45);
  task(db, pid, "T-3", "SERVER", 0);
  run(db, pid, "T-3", "haiku", 0.4, 5); // только факт
  const rep = buildModelAreaReport(db, pid);
  assert.equal(ModelAreaReportSchema.safeParse(rep).success, true);
  assert.deepEqual(rep.map((r) => [r.area, r.model, r.exam !== null, r.real !== null]), [
    ["SERVER", "haiku", false, true],
    ["SERVER", "sonnet", true, false],
    ["WEB", "opus", true, true],
  ]);
  const web = rep[2]!;
  assert.deepEqual(web.exam, { passed: 1, total: 2, avg_file_match: 0.75, avg_cost_usd: 0.15, avg_seconds: 15.5 });
  assert.deepEqual(web.real, { tasks: 2, avg_returns: 1.5, avg_cost_usd: 0.3, avg_seconds: 45 });
  assert.deepEqual(rep[0]!.real, { tasks: 1, avg_returns: 0, avg_cost_usd: 0.4, avg_seconds: 5 });
  assert.equal(rep[0]!.exam, null);
});

test("отчёт: модель из usage главнее runs.model; не worker, без области, old и без модели не входят", () => {
  const { db, pid } = setup();
  task(db, pid, "T-1", "WEB", 0);
  run(db, pid, "T-1", "alias", 0.1, 10, { usageModel: "real-model" });
  run(db, pid, "T-1", "reviewer-m", 1, 10, { role: "reviewer" });
  run(db, pid, "T-1", "", 1, 10);
  task(db, pid, "T-2", "", 0);
  run(db, pid, "T-2", "m", 1, 10);
  task(db, pid, "T-3", "WEB", 0, "old");
  run(db, pid, "T-3", "m", 1, 10);
  const rep = buildModelAreaReport(db, pid);
  assert.deepEqual(rep.map((r) => r.model), ["real-model"]);
});

test("отчёт: чужой проект не попадает", () => {
  const { db, pid } = setup();
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/demo-exam-report-2" }), "2026-12-01 10:00").id;
  exam(db, other, "opus", "WEB");
  task(db, other, "T-1", "WEB", 0);
  run(db, other, "T-1", "opus", 1, 10);
  assert.deepEqual(buildModelAreaReport(db, pid), []);
  assert.equal(buildModelAreaReport(db, other).length, 1);
});

test("GET /api/projects/:pid/exam-report: отчёт, пустой список и 404", async (t) => {
  const { db, pid } = setup();
  const app = Fastify();
  registerErrorHandler(app);
  registerExamReport(app, { db });
  t.after(() => app.close());
  const empty = await app.inject({ method: "GET", url: `/api/projects/${pid}/exam-report` });
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(empty.json(), []);
  exam(db, pid, "opus", "WEB");
  const full = await app.inject({ method: "GET", url: `/api/projects/${pid}/exam-report` });
  assert.equal(ModelAreaReportSchema.parse(full.json()).length, 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/projects/999/exam-report" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/api/projects/abc/exam-report" })).statusCode, 404);
});
