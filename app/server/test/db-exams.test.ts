import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  examAreaSummary,
  examCost,
  examSummary,
  finishExam,
  getExam,
  insertExam,
  listExamItems,
  listExams,
  runningExams,
  skipPendingItems,
  updateExamItem,
} from "../src/db/exams.ts";

const S0 = "2026-11-30 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-exams" }), "2026-11-30 10:00").id;
  return { db, pid };
}

const items = [
  { task_id: "SPR-1-SERVER-A", title: "A", complexity: "easy" as const, merged: "abcdef1" },
  { task_id: "SPR-1-SERVER-B", title: "B", complexity: "hard" as const, merged: "abcdef2" },
  { task_id: "SPR-1-SERVER-C", title: "C", complexity: "hard" as const, merged: "abcdef3" },
];

test("exams: пустая база — пустые списки и сводка", () => {
  const { db, pid } = setup();
  assert.deepEqual(listExams(db, pid), []);
  assert.deepEqual(runningExams(db), []);
  assert.deepEqual(examSummary(db), []);
  assert.equal(getExam(db, 1), undefined);
  assert.equal(examCost(db, 1), 0);
});

test("exams: запись, задачи по порядку, итог, сводка модель × сложность", () => {
  const { db, pid } = setup();
  const e = insertExam(db, { project_id: pid, engine: "claude", model: "opus", size: 5, complexity: null, budget_usd: 10, started: S0, items });
  assert.equal(e.status, "running");
  assert.equal(e.complexity, null);
  const [a, b, c] = listExamItems(db, e.id);
  assert.deepEqual([a!.task_id, b!.task_id, c!.task_id], items.map((i) => i.task_id));
  assert.equal(a!.status, "pending");
  assert.equal(a!.check_ok, null);
  assert.equal(a!.file_match, null);

  updateExamItem(db, a!.id, { status: "done", passed: true, check_ok: true, cost_usd: 1, seconds: 10, file_match: 1 });
  updateExamItem(db, b!.id, { status: "done", passed: false, check_ok: false, cost_usd: 3, seconds: 30 });
  updateExamItem(db, c!.id, {});
  assert.equal(examCost(db, e.id), 4);
  skipPendingItems(db, e.id);
  assert.equal(listExamItems(db, e.id)[2]!.status, "skipped");
  finishExam(db, e.id, "finished", S0, "ок");
  // повторное завершение не перезаписывает итог
  finishExam(db, e.id, "stopped", S0, "иначе");
  assert.equal(getExam(db, e.id)!.status, "finished");
  assert.equal(getExam(db, e.id)!.reason, "ок");

  assert.deepEqual(examSummary(db, { examId: e.id }), [
    { engine: "claude", model: "opus", complexity: "easy", passed: 1, total: 1, avg_cost_usd: 1, avg_seconds: 10 },
    { engine: "claude", model: "opus", complexity: "hard", passed: 0, total: 1, avg_cost_usd: 3, avg_seconds: 30 },
  ]);
  assert.deepEqual(examSummary(db, { projectId: pid + 1 }), []);
});

test("exams: удаление проекта убирает его экзамены", () => {
  const { db, pid } = setup();
  const e = insertExam(db, { project_id: pid, engine: "fake", model: "m", size: 5, complexity: "hard", budget_usd: 1, started: S0, items });
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(getExam(db, e.id), undefined);
  assert.deepEqual(listExamItems(db, e.id), []);
});

test("exams: area сохраняется у экзамена и задач, старые строки читаются с null", () => {
  const { db, pid } = setup();
  const old = insertExam(db, { project_id: pid, engine: "claude", model: "opus", size: 5, complexity: null, budget_usd: 10, started: S0, items });
  assert.equal(old.area, null);
  assert.equal(old.series_id, null);
  assert.equal(listExamItems(db, old.id)[0]!.area, null);
  const e = insertExam(db, {
    project_id: pid, engine: "claude", model: "opus", size: 2, complexity: null, area: "WEB", budget_usd: 10, started: S0,
    items: [{ ...items[0]!, area: "WEB" }],
  });
  assert.equal(getExam(db, e.id)!.area, "WEB");
  assert.equal(listExamItems(db, e.id)[0]!.area, "WEB");
});

test("examAreaSummary: вид × движок × модель, только done/error с area, дробные средние", () => {
  const { db, pid } = setup();
  const mk = (model: string, area: string | null) =>
    insertExam(db, {
      project_id: pid, engine: "claude", model, size: 3, complexity: null, area, budget_usd: 10, started: S0,
      items: [
        { ...items[0]!, area },
        { ...items[1]!, area },
        { ...items[2]!, area },
      ],
    });
  const a = mk("opus", "WEB");
  const [x, y, z] = listExamItems(db, a.id);
  updateExamItem(db, x!.id, { status: "done", passed: true, file_match: 0.1, cost_usd: 0.1, seconds: 10 });
  updateExamItem(db, y!.id, { status: "error", passed: false, file_match: 0.2, cost_usd: 0.2, seconds: 21 });
  updateExamItem(db, z!.id, { status: "skipped", cost_usd: 5 });
  const none = mk("opus", null);
  updateExamItem(db, listExamItems(db, none.id)[0]!.id, { status: "done", passed: true });
  const s = mk("haiku", "SERVER");
  updateExamItem(db, listExamItems(db, s.id)[0]!.id, { status: "done", passed: true, cost_usd: 1, seconds: 4 });
  assert.deepEqual(examAreaSummary(db, pid), [
    { area: "SERVER", engine: "claude", model: "haiku", passed: 1, total: 1, avg_file_match: null, avg_cost_usd: 1, avg_seconds: 4 },
    { area: "WEB", engine: "claude", model: "opus", passed: 1, total: 2, avg_file_match: 0.15, avg_cost_usd: 0.15, avg_seconds: 15.5 },
  ]);
  assert.deepEqual(examAreaSummary(db, pid + 1), []);
});
