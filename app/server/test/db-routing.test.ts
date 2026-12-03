import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DEFAULT_ROUTING, EMPTY_PROJECT_ROUTING } from "@sheberhana/shared";
import type { ProjectRouting, RoutingSettings, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, insertTask } from "../src/db/tasks.ts";
import { insertRun } from "../src/db/runs.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { effectiveRouting, getProjectRouting, getRouting, routeHistory, setProjectRouting, setRouting } from "../src/db/routing.ts";

const T0 = "2026-11-25 10:00";
const S0 = "2026-11-25 10:00:00";

function mkTask(pid: number, id: string): Task {
  return {
    id, project_id: pid, title: "Заголовок", sprint: 9, area: "SERVER", priority: "P1", status: "work",
    branch: `task/${id}`, scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
  };
}

const rule = (model: string) => ({ engine: "claude", model });

test("settings: get/set, замена обновляет значение и время", () => {
  const db = openDb(":memory:");
  assert.equal(getSetting(db, "x"), undefined);
  setSetting(db, "x", "1");
  setSetting(db, "x", "2");
  assert.equal(getSetting(db, "x"), "2");
  assert.match(String(db.prepare("SELECT updated_at FROM settings WHERE key = 'x'").get()!.updated_at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  db.close();
});

test("свежая база отдаёт правила по умолчанию; запись и чтение общих", () => {
  const db = openDb(":memory:");
  assert.deepEqual(getRouting(db), DEFAULT_ROUTING);
  const s: RoutingSettings = { rules: { easy: null, normal: rule("m1"), hard: rule("m2") }, escalate_after: 4 };
  setRouting(db, s);
  assert.deepEqual(getRouting(db), s);
  assert.throws(() => setRouting(db, { ...s, escalate_after: 0 }));
  assert.deepEqual(getRouting(db), s, "неверное не записано");
  db.close();
});

test("общие правила: нет строки, битый JSON, не схема → по умолчанию", () => {
  const db = openDb(":memory:");
  setSetting(db, "routing", "{не json");
  assert.deepEqual(getRouting(db), DEFAULT_ROUTING);
  setSetting(db, "routing", '{"rules":1}');
  assert.deepEqual(getRouting(db), DEFAULT_ROUTING);
  db.prepare("DELETE FROM settings WHERE key = 'routing'").run();
  assert.deepEqual(getRouting(db), DEFAULT_ROUTING);
  db.close();
});

test("правила проекта: запись, чтение, независимость проектов, порча → пусто", () => {
  const db = openDb(":memory:");
  assert.deepEqual(getProjectRouting(db, 1), EMPTY_PROJECT_ROUTING);
  const p: ProjectRouting = { rules: { easy: rule("a"), normal: null, hard: null }, escalate_after: 3 };
  setProjectRouting(db, 1, p);
  assert.deepEqual(getProjectRouting(db, 1), p);
  assert.deepEqual(getProjectRouting(db, 2), EMPTY_PROJECT_ROUTING);
  assert.throws(() => setProjectRouting(db, 1, { ...p, escalate_after: 99 }));
  setSetting(db, "routing.project.1", "[[");
  assert.deepEqual(getProjectRouting(db, 1), EMPTY_PROJECT_ROUTING);
  setSetting(db, "routing.project.1", '{"rules":{}}');
  assert.deepEqual(getProjectRouting(db, 1), EMPTY_PROJECT_ROUTING);
  db.close();
});

test("effectiveRouting: все сочетания проект/общее/нет и порог", () => {
  const g: RoutingSettings = { rules: { easy: rule("g-easy"), normal: null, hard: null }, escalate_after: 2 };
  const p: ProjectRouting = { rules: { easy: null, normal: rule("p-normal"), hard: null }, escalate_after: null };
  const e = effectiveRouting(g, p);
  assert.deepEqual(e.rules.easy, { rule: rule("g-easy"), from: "global" });
  assert.deepEqual(e.rules.normal, { rule: rule("p-normal"), from: "project" });
  assert.deepEqual(e.rules.hard, { rule: null, from: "none" });
  assert.equal(e.escalate_after, 2);
  assert.equal(e.escalate_from, "global");

  const both = effectiveRouting(
    { rules: { easy: rule("g"), normal: rule("g"), hard: rule("g") }, escalate_after: 2 },
    { rules: { easy: rule("p"), normal: rule("p"), hard: rule("p") }, escalate_after: 5 },
  );
  for (const l of ["easy", "normal", "hard"] as const) assert.deepEqual(both.rules[l], { rule: rule("p"), from: "project" });
  assert.equal(both.escalate_after, 5);
  assert.equal(both.escalate_from, "project");

  const empty = effectiveRouting({ rules: { easy: null, normal: null, hard: null }, escalate_after: 3 }, EMPTY_PROJECT_ROUTING);
  for (const l of ["easy", "normal", "hard"] as const) assert.deepEqual(empty.rules[l], { rule: null, from: "none" });
  assert.deepEqual(effectiveRouting(DEFAULT_ROUTING, EMPTY_PROJECT_ROUTING).rules.hard.from, "global");

  const gCopy = structuredClone(g);
  effectiveRouting(g, p);
  assert.deepEqual(g, gCopy, "входные данные не меняются");
});

test("routeHistory: запуски исполнителя и проверяющего, записи с run_id и без, старый пустой kind", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  insertTask(db, mkTask(pid, "SPR-9-A-X"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-OTHER"), "");
  const base = { project_id: pid, task_id: "SPR-9-A-X", engine: "claude", started: S0 } as const;
  const w = insertRun(db, { ...base, agent: "dev-1", role: "worker", complexity: "hard", model_source: "project_rule" });
  const rv = insertRun(db, { ...base, agent: "rev-1", role: "reviewer" });

  const e1 = addEvent(db, pid, "SPR-9-A-X", T0, "lead", "создана");
  const e2 = addEvent(db, pid, "SPR-9-A-X", T0, "dev-1", "взял в работу", "take", w.id);
  addEvent(db, pid, "SPR-9-A-OTHER", T0, "lead", "чужая");
  const e3 = addEvent(db, pid, "SPR-9-A-X", T0, "rev-1", "ВОЗВРАЩЕНА С ПРОВЕРКИ: x", "reject", rv.id);
  db.prepare("UPDATE task_events SET kind = '' WHERE id = ?").run(e1.id);
  const e4 = addEvent(db, pid, "SPR-9-A-X", T0, "dev-1", "готово", "done");
  db.prepare("UPDATE task_events SET kind = '' WHERE id = ?").run(e4.id);

  const h = routeHistory(db, pid, "SPR-9-A-X");
  assert.deepEqual(h.map((r) => r.event_id), [e1.id, e2.id, e3.id, e4.id]);
  assert.deepEqual(h[0], { event_id: e1.id, kind: "created", text: "создана", run_id: null, run_role: null, run_complexity: null, run_source: null });
  assert.deepEqual(h[1], { event_id: e2.id, kind: "take", text: "взял в работу", run_id: w.id, run_role: "worker", run_complexity: "hard", run_source: "project_rule" });
  assert.deepEqual(h[2], { event_id: e3.id, kind: "reject", text: "ВОЗВРАЩЕНА С ПРОВЕРКИ: x", run_id: rv.id, run_role: "reviewer", run_complexity: null, run_source: null });
  assert.equal(h[3]!.kind, "done");
  assert.deepEqual(routeHistory(db, pid, "SPR-9-A-NONE"), []);
  db.close();
});
