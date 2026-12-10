import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, deletePlanDrafts, getTask, insertTask, listEvents, listPlanTasks } from "../src/db/tasks.ts";
import { insertRun } from "../src/db/runs.ts";
import { getPlan, insertPlan, listPlans, listPlansByStatus, runningPlan, runningPlans, updatePlan } from "../src/db/plans.ts";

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

const base = { goal: "цель", engine: "claude", max_turns: 100, created: S0 };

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

test("несколько running в одном проекте допустимы, runningPlans — по возрастанию id", () => {
  const { db, pid, pid2 } = setup();
  const p = insertPlan(db, { ...base, project_id: pid });
  const p2 = insertPlan(db, { ...base, project_id: pid });
  assert.equal(p2.status, "running");
  const other = insertPlan(db, { ...base, project_id: pid2 });
  assert.deepEqual(runningPlans(db, pid).map((x) => x.id), [p.id, p2.id]);
  assert.deepEqual(runningPlans(db, pid2).map((x) => x.id), [other.id]);
  assert.equal(runningPlan(db, pid)!.id, p.id);
  updatePlan(db, p.id, { status: "failed", updated: S1 });
  assert.deepEqual(runningPlans(db, pid).map((x) => x.id), [p2.id]);
  assert.equal(runningPlan(db, pid)!.id, p2.id);
  updatePlan(db, p2.id, { status: "failed", updated: S1 });
  assert.deepEqual(runningPlans(db, pid), []);
  assert.equal(runningPlan(db, pid), undefined);
  assert.equal(updatePlan(db, p.id, { status: "running", updated: S1 }).status, "running");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'plans_one_running'").get(), undefined);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'plans_running'").get());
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

test("plans.kind: вид task разрешён, неизвестный — CHECK", () => {
  const { db, pid } = setup();
  const quick = insertPlan(db, { ...base, project_id: pid, kind: "task" });
  assert.equal(getPlan(db, quick.id)!.kind, "task");
  assert.throws(() => db.prepare("UPDATE plans SET kind = 'other' WHERE id = ?").run(quick.id), /CHECK/);
  db.close();
});
