import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, deletePlanDrafts, getTask, insertTask, listEvents, listPlanTasks } from "../src/db/tasks.ts";
import { insertRun } from "../src/db/runs.ts";
import { getPlan, insertPlan, listPlans, listPlansByStatus, runningPlan, updatePlan } from "../src/db/plans.ts";

const T0 = "2026-11-25 10:00";
const S0 = "2026-11-25 10:00:00";
const S1 = "2026-11-25 10:05:00";

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: "Заголовок",
    sprint: 11,
    area: "SERVER",
    priority: "P1",
    status: "draft",
    branch: `task/${id}`,
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
    ...extra,
  };
}

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function assertHas(actual: string[], expected: string[]): void {
  for (const e of expected) assert.ok(actual.includes(e), `нет «${e}» среди ${actual.join(", ")}`);
}

function columns(db: DatabaseSync, table: string): string[] {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name));
}

const base = { goal: "цель", engine: "claude", max_turns: 100, created: S0 };

test("свежая база: миграция 8 plans, таблица plans, колонка tasks.plan_id, индексы", () => {
  assert.equal(MIGRATIONS[7]!.version, 8);
  assert.equal(MIGRATIONS[7]!.name, "plans");
  const db = openDb(":memory:");
  const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(version.user_version, MIGRATIONS.length);
  assertHas(columns(db,"plans"), [
    "id", "project_id", "goal", "status", "engine", "model", "max_turns", "run_id",
    "summary", "questions", "error", "file_errors", "created", "updated", "kind",
    "parallel", "approved_at", "swarm_finished", "title",
  ]);
  assert.ok(columns(db, "tasks").includes("plan_id"));
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('plans_project','plans_one_running','tasks_plan') ORDER BY name").all();
  assertHas(idx.map((r) => r.name as string), ["plans_one_running", "plans_project", "tasks_plan"]);
  db.close();
});

test("база версии 7 с задачей доходит до последней версии без потерь", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 7));
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, model, complexity, created, updated)
     VALUES (1, 'SPR-1-A-X', 'x', 1, 'A', 'P1', 'work', 'task/SPR-1-A-X', 'sonnet', 'hard', ?, ?)`,
  ).run(T0, T0);
  db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text, kind) VALUES (1, 'SPR-1-A-X', ?, 'dev-1', 'шаг', 'note')").run(T0);
  assert.deepEqual(migrate(db), { from: 7, to: MIGRATIONS.length });
  const task = getTask(db, 1, "SPR-1-A-X")!;
  assert.equal(task.title, "x");
  assert.equal(task.model, "sonnet");
  assert.equal(task.complexity, "hard");
  assert.ok(!("plan_id" in task));
  assert.equal(listEvents(db, 1, "SPR-1-A-X").length, 1);
  db.close();
});

test("insertPlan / getPlan / listPlans / listPlansByStatus / runningPlan / updatePlan", () => {
  const { db, pid, pid2 } = setup();
  const p1 = insertPlan(db, { ...base, project_id: pid });
  assert.deepEqual(p1, {
    id: p1.id,
    project_id: pid,
    goal: "цель",
    title: "цель",
    kind: "tasks",
    status: "running",
    engine: "claude",
    max_turns: 100,
    run_id: null,
    summary: "",
    questions: "",
    error: "",
    file_errors: [],
    created: S0,
    updated: S0,
  });
  assert.ok(!("model" in p1));
  assert.deepEqual(getPlan(db, p1.id), p1);
  assert.equal(getPlan(db, 999), undefined);
  assert.deepEqual(runningPlan(db, pid), p1);
  assert.equal(runningPlan(db, pid2), undefined);

  const run = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine: "claude", started: S0 });
  const upd = updatePlan(db, p1.id, {
    status: "ready",
    run_id: run.id,
    model: "claude-opus-5-5",
    summary: "итог",
    questions: "вопрос?",
    error: "",
    file_errors: [{ file: "a.md", text: "плохо" }],
    updated: S1,
  });
  assert.equal(upd.status, "ready");
  assert.equal(upd.run_id, run.id);
  assert.equal(upd.model, "claude-opus-5-5");
  assert.equal(upd.summary, "итог");
  assert.equal(upd.questions, "вопрос?");
  assert.deepEqual(upd.file_errors, [{ file: "a.md", text: "плохо" }]);
  assert.equal(upd.updated, S1);
  assert.equal(upd.created, S0);
  assert.equal(runningPlan(db, pid), undefined);

  const onlyTime = updatePlan(db, p1.id, { updated: "2026-11-25 11:00:00" });
  assert.equal(onlyTime.summary, "итог");
  assert.equal(onlyTime.updated, "2026-11-25 11:00:00");
  assert.ok(!("model" in updatePlan(db, p1.id, { model: "", updated: S1 })));
  assert.throws(() => updatePlan(db, 999, { updated: S1 }), /не найден/);

  const p2 = insertPlan(db, { ...base, project_id: pid, model: "m" });
  assert.equal(p2.model, "m");
  const p3 = insertPlan(db, { ...base, project_id: pid2 });
  assert.deepEqual(listPlans(db, pid).map((p) => p.id), [p2.id, p1.id]);
  assert.deepEqual(listPlans(db, pid2).map((p) => p.id), [p3.id]);
  assert.deepEqual(listPlansByStatus(db, ["running"]).map((p) => p.id), [p3.id, p2.id]);
  assert.deepEqual(listPlansByStatus(db, ["running"], pid).map((p) => p.id), [p2.id]);
  assert.deepEqual(listPlansByStatus(db, ["ready", "running"], pid).map((p) => p.id), [p2.id, p1.id]);
  assert.deepEqual(listPlansByStatus(db, []), []);

  assert.throws(() => db.prepare("UPDATE plans SET status = 'weird' WHERE id = ?").run(p1.id), /CHECK/);
  db.close();
});

test("второй running в проекте — ошибка UNIQUE, в другом проекте — можно", () => {
  const { db, pid, pid2 } = setup();
  const p = insertPlan(db, { ...base, project_id: pid });
  assert.throws(() => insertPlan(db, { ...base, project_id: pid }), /UNIQUE/);
  assert.equal(insertPlan(db, { ...base, project_id: pid2 }).status, "running");
  updatePlan(db, p.id, { status: "failed", updated: S1 });
  assert.equal(insertPlan(db, { ...base, project_id: pid }).status, "running");
  assert.throws(() => updatePlan(db, p.id, { status: "running", updated: S1 }), /UNIQUE/);
  db.close();
});

test("insertTask с plan_id → getTask и listPlanTasks его возвращают", () => {
  const { db, pid } = setup();
  const p = insertPlan(db, { ...base, project_id: pid });
  const t = insertTask(db, mkTask(pid, "SPR-11-A-B", { plan_id: p.id, priority: "P2" }), "");
  insertTask(db, mkTask(pid, "SPR-11-A-A", { plan_id: p.id, priority: "P2" }), "");
  insertTask(db, mkTask(pid, "SPR-11-A-Z", { plan_id: p.id, priority: "P0" }), "");
  insertTask(db, mkTask(pid, "SPR-11-A-FREE"), "");
  assert.equal(t.plan_id, p.id);
  assert.equal(getTask(db, pid, "SPR-11-A-B")!.plan_id, p.id);
  assert.ok(!("plan_id" in getTask(db, pid, "SPR-11-A-FREE")!));
  assert.deepEqual(listPlanTasks(db, pid, p.id).map((x) => x.id), ["SPR-11-A-Z", "SPR-11-A-A", "SPR-11-A-B"]);
  assert.throws(() => insertTask(db, mkTask(pid, "SPR-11-A-BAD", { plan_id: 999 }), ""), /FOREIGN KEY/);
  db.close();
});

test("deletePlanDrafts удаляет только черновики этого плана в этом проекте", () => {
  const { db, pid, pid2 } = setup();
  const p = insertPlan(db, { ...base, project_id: pid });
  const other = insertPlan(db, { ...base, project_id: pid2 });
  insertTask(db, mkTask(pid, "SPR-11-A-D1", { plan_id: p.id }), "");
  insertTask(db, mkTask(pid, "SPR-11-A-D2", { plan_id: p.id }), "");
  insertTask(db, mkTask(pid, "SPR-11-A-NEW", { plan_id: p.id, status: "new" }), "");
  insertTask(db, mkTask(pid, "SPR-11-A-FREE"), "");
  insertTask(db, mkTask(pid2, "SPR-11-A-OTHER", { plan_id: other.id }), "");
  addEvent(db, pid, "SPR-11-A-D1", T0, "lead", "создана", "created");

  assert.deepEqual(deletePlanDrafts(db, pid2, p.id), []);
  assert.deepEqual(deletePlanDrafts(db, pid, p.id), ["SPR-11-A-D1", "SPR-11-A-D2"]);
  assert.equal(getTask(db, pid, "SPR-11-A-D1"), undefined);
  assert.equal(listEvents(db, pid, "SPR-11-A-D1").length, 0);
  assert.equal(getTask(db, pid, "SPR-11-A-NEW")!.status, "new");
  assert.ok(getTask(db, pid, "SPR-11-A-FREE"));
  assert.equal(getTask(db, pid2, "SPR-11-A-OTHER")!.plan_id, other.id);
  assert.deepEqual(deletePlanDrafts(db, pid, p.id), []);
  db.close();
});

test("удаление плана обнуляет plan_id у задач; удаление проекта удаляет планы", () => {
  const { db, pid, pid2 } = setup();
  const p = insertPlan(db, { ...base, project_id: pid });
  insertTask(db, mkTask(pid, "SPR-11-A-X", { plan_id: p.id, status: "new" }), "");
  db.prepare("DELETE FROM plans WHERE id = ?").run(p.id);
  const t = getTask(db, pid, "SPR-11-A-X")!;
  assert.ok(!("plan_id" in t));
  assert.equal(db.prepare("SELECT plan_id FROM tasks WHERE id = 'SPR-11-A-X'").get()!.plan_id, null);

  const q = insertPlan(db, { ...base, project_id: pid2 });
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid2);
  assert.equal(getPlan(db, q.id), undefined);
  db.close();
});

test("удаление запуска обнуляет run_id плана", () => {
  const { db, pid } = setup();
  const run = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine: "claude", started: S0 });
  const p = insertPlan(db, { ...base, project_id: pid });
  updatePlan(db, p.id, { run_id: run.id, updated: S1 });
  db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
  assert.equal(getPlan(db, p.id)!.run_id, null);
  db.close();
});

test("миграция 17 plan_kind_task: старые планы, ссылки задач, предложений и вопросов сохраняются; вид task разрешён", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const v17 = MIGRATIONS.findIndex((m) => m.name === "plan_kind_task") + 1;
  assert.equal(v17, 17);
  migrate(db, MIGRATIONS.slice(0, v17 - 1));
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare(
    "INSERT INTO runs (project_id, task_id, agent, role, engine, started, status) VALUES (1, NULL, 'lead', 'lead', 'claude', ?, 'ok')",
  ).run(S0);
  const plan = db.prepare(
    `INSERT INTO plans (project_id, goal, kind, status, engine, model, max_turns, run_id, summary, questions, error, file_errors, created, updated)
     VALUES (1, ?, ?, ?, 'claude', ?, 100, ?, ?, '', '', ?, ?, ?)`,
  );
  plan.run("нарезать", "tasks", "approved", "claude-opus-5-5", 1, "итог", '[{"file":"a.md","text":"ошибка"}]', S0, S1);
  plan.run("идея", "kb_draft", "ready", null, null, "", "[]", S0, S0);
  plan.run("идёт", "tasks", "running", null, null, "", "[]", S1, S1);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, plan_id, created, updated)
     VALUES (1, 'SPR-1-A-X', 'x', 1, 'A', 'P1', 'new', 'task/SPR-1-A-X', 1, ?, ?)`,
  ).run(T0, T0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated)
     VALUES (1, 'SPR-1-A-Y', 'y', 1, 'A', 'P1', 'new', 'task/SPR-1-A-Y', ?, ?)`,
  ).run(T0, T0);
  db.prepare(
    "INSERT INTO kb_proposals (project_id, plan_id, file, title, kind, body, created) VALUES (1, 2, 'p.md', 'Страница', 'free', 'текст', ?)",
  ).run(S0);
  db.prepare("INSERT INTO kb_questions (project_id, plan_id, text, asked_by, created) VALUES (1, 2, 'вопрос?', 'lead', ?)").run(S0);
  const before = db.prepare("SELECT * FROM plans ORDER BY id").all();

  assert.deepEqual(migrate(db), { from: v17 - 1, to: MIGRATIONS.length });
  // поля роя (миграция 25) у старых планов — по умолчанию: без роя
  assert.deepEqual(
    db.prepare("SELECT * FROM plans ORDER BY id").all().map((r) => ({ ...r })),
    before.map((r) => ({ ...r, parallel: 1, approved_at: null, swarm_finished: null, title: r.goal })),
  );
  assert.deepEqual(
    listPlans(db, 1).map((p) => [p.id, p.kind, p.status]),
    [
      [3, "tasks", "running"],
      [2, "kb_draft", "ready"],
      [1, "tasks", "approved"],
    ],
  );
  assert.deepEqual(getPlan(db, 1)!.file_errors, [{ file: "a.md", text: "ошибка" }]);
  assert.equal(getPlan(db, 1)!.run_id, 1);
  assert.equal(getTask(db, 1, "SPR-1-A-X")!.plan_id, 1);
  assert.ok(!("plan_id" in getTask(db, 1, "SPR-1-A-Y")!));
  assert.deepEqual(
    db.prepare("SELECT plan_id, title FROM kb_proposals").all().map((r) => ({ ...r })),
    [{ plan_id: 2, title: "Страница" }],
  );
  assert.deepEqual(
    db.prepare("SELECT plan_id, text FROM kb_questions").all().map((r) => ({ ...r })),
    [{ plan_id: 2, text: "вопрос?" }],
  );
  // служебные таблицы миграции убраны, индексы на месте, внешние ключи целы
  const temp = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'm17%' OR name LIKE 'plans_v%')").all();
  assert.deepEqual(temp, []);
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'plans' ORDER BY name").all();
  assertHas(idx.map((r) => r.name as string), ["plans_one_running", "plans_project"]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  // новый вид task разрешён, чужой — нет; второй running — по-прежнему нельзя
  assert.throws(() => insertPlan(db, { ...base, project_id: 1, kind: "task" }), /UNIQUE/);
  updatePlan(db, 3, { status: "stopped", updated: S1 });
  const quick = insertPlan(db, { ...base, project_id: 1, kind: "task" });
  assert.equal(getPlan(db, quick.id)!.kind, "task");
  assert.throws(() => db.prepare("UPDATE plans SET kind = 'other' WHERE id = ?").run(quick.id), /CHECK/);
  // удаление плана по-прежнему обнуляет plan_id у задач и удаляет предложения
  db.prepare("DELETE FROM plans WHERE id = 1").run();
  assert.ok(!("plan_id" in getTask(db, 1, "SPR-1-A-X")!));
  db.prepare("DELETE FROM plans WHERE id = 2").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM kb_proposals").get()!.n, 0);
  assert.equal(db.prepare("SELECT plan_id FROM kb_questions").get()!.plan_id, null);
  db.close();
});
