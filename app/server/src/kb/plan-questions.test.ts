import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO, CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { listActions } from "../db/autopilot.ts";
import { openDb } from "../db/index.ts";
import { getQuestion, insertQuestion } from "../db/kb.ts";
import { insertPlan, updatePlan } from "../db/plans.ts";
import { insertProject } from "../db/projects.ts";
import { insertTask } from "../db/tasks.ts";
import { KB_QUESTIONS_SQL } from "../overview/attention-sql.ts";
import { closePlanQuestions, PLAN_QUESTION_DEFAULT_ANSWER } from "./plan-questions.ts";

const T0 = "2026-12-11 10:00";
const T1 = "2026-12-11 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-plan-q" }), T0).id;
  return { db, p };
}

function plan(db: DatabaseSync, p: number) {
  return insertPlan(db, { project_id: p, goal: "цель", engine: "claude", max_turns: 5, created: T1 } as never);
}

function task(db: DatabaseSync, p: number, planId: number, id: string, status: Task["status"], merged: string | null): void {
  insertTask(db, {
    id, project_id: p, title: id, sprint: 1, area: "SERVER", priority: "P2", status, owner: null, branch: `task/${id}`,
    scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0, plan_id: planId, merged,
  } as unknown as Task, "");
}

function ask(db: DatabaseSync, p: number, planId: number | null, text = "вопрос") {
  return insertQuestion(db, { project_id: p, page_id: null, plan_id: planId, text, asked_by: "lead", created: T1 });
}

const waiting = (db: DatabaseSync): number => db.prepare(KB_QUESTIONS_SQL).all(null).length;

test("отклонённый план: вопросы закрыты, действие в журнале", () => {
  const { db, p } = setup();
  const pl = plan(db, p);
  const q1 = ask(db, p, pl.id, "а");
  const q2 = ask(db, p, pl.id, "б");
  assert.equal(closePlanQuestions(db), 0);
  updatePlan(db, pl.id, { status: "discarded", updated: T1 });
  assert.equal(waiting(db), 0, "страховка в «Ждёт меня»");
  assert.equal(closePlanQuestions(db), 2);
  for (const q of [q1, q2]) {
    const got = getQuestion(db, q.id)!;
    assert.equal(got.status, "answered");
    assert.equal(got.answer, PLAN_QUESTION_DEFAULT_ANSWER);
    assert.equal(got.answered_by, AUTOPILOT_WHO);
  }
  const acts = listActions(db, p).filter((a) => a.action === "answer_kb_question");
  assert.equal(acts.length, 2);
  assert.deepEqual(acts.map((a) => a.question_id).sort(), [q1.id, q2.id].sort());
});

test("все задачи влиты или old: закрыт; часть не влита: остаётся", () => {
  const { db, p } = setup();
  const pl = plan(db, p);
  const q = ask(db, p, pl.id);
  task(db, p, pl.id, "SPR-1-SERVER-A", "done", "abc1234");
  task(db, p, pl.id, "SPR-1-SERVER-B", "work", null);
  assert.equal(waiting(db), 1);
  assert.equal(closePlanQuestions(db), 0);
  assert.equal(getQuestion(db, q.id)!.status, "open");
  db.prepare("UPDATE tasks SET status = 'old' WHERE id = 'SPR-1-SERVER-B'").run();
  assert.equal(waiting(db), 0);
  assert.equal(closePlanQuestions(db), 1);
  assert.equal(getQuestion(db, q.id)!.status, "answered");
});

test("вопрос без плана и план без задач не трогаются; повтор не дублирует", () => {
  const { db, p } = setup();
  const live = plan(db, p);
  const free = ask(db, p, null);
  const liveQ = ask(db, p, live.id);
  assert.equal(closePlanQuestions(db), 0);
  assert.equal(getQuestion(db, free.id)!.status, "open");
  assert.equal(getQuestion(db, liveQ.id)!.status, "open");
  assert.equal(waiting(db), 2);

  updatePlan(db, live.id, { status: "discarded", updated: T1 });
  assert.equal(closePlanQuestions(db, { projectId: p, planId: live.id }), 1);
  assert.equal(closePlanQuestions(db), 0);
  assert.equal(listActions(db, p).filter((a) => a.action === "answer_kb_question").length, 1);
  assert.equal(getQuestion(db, free.id)!.status, "open");
});
