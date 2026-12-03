import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan } from "../src/db/plans.ts";
import { countOpenQuestions, listQuestions } from "../src/db/kb.ts";
import { BoardError } from "../src/core/errors.ts";
import { createPage } from "../src/kb/pages.ts";
import { answerQuestion, askQuestion, questionLines, questionsFromText } from "../src/kb/questions.ts";

const OWNER = { name: KB_OWNER, kind: "owner" as const };
const T0 = "2026-11-26 10:00";

function setup(): { db: DatabaseSync; pid: number; pid2: number; planId: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  const planId = insertPlan(db, {
    goal: "цель",
    engine: "claude",
    max_turns: 100,
    created: "2026-11-26 10:00:00",
    project_id: pid,
    kind: "kb_draft",
  }).id;
  return { db, pid, pid2, planId };
}

function code(c: string) {
  return (e: unknown) => e instanceof BoardError && e.code === c;
}

test("askQuestion: открытый вопрос, страница и план своего проекта", () => {
  const { db, pid, pid2, planId } = setup();
  const page = createPage(db, pid, { title: "Требования", kind: "requirements" }, OWNER);
  const q = askQuestion(db, pid, { text: "  Кто пользователь?  ", page_id: page.id, plan_id: planId }, "lead");
  assert.equal(q.status, "open");
  assert.equal(q.text, "Кто пользователь?");
  assert.equal(q.page_id, page.id);
  assert.equal(q.plan_id, planId);
  assert.equal(q.asked_by, "lead");
  assert.equal(countOpenQuestions(db, pid), 1);

  assert.throws(() => askQuestion(db, pid2, { text: "x", page_id: page.id }, "lead"), code("bad_request"));
  assert.throws(() => askQuestion(db, pid2, { text: "x", plan_id: planId }, "lead"), code("bad_request"));
  assert.throws(() => askQuestion(db, pid, { text: "   " }, "lead"), code("bad_request"));
});

test("answerQuestion: ответ, переответ заменяет, чужой проект — not_found", () => {
  const { db, pid, pid2 } = setup();
  const q = askQuestion(db, pid, { text: "Срок?" }, "lead");
  const a = answerQuestion(db, pid, q.id, "Март", OWNER);
  assert.equal(a.status, "answered");
  assert.equal(a.answer, "Март");
  assert.equal(a.answered_by, KB_OWNER);
  assert.ok(a.answered);
  assert.equal(countOpenQuestions(db, pid), 0);

  const b = answerQuestion(db, pid, q.id, "Апрель", OWNER);
  assert.equal(b.answer, "Апрель");
  assert.equal(b.status, "answered");

  assert.throws(() => answerQuestion(db, pid2, q.id, "x", OWNER), code("not_found"));
  assert.throws(() => answerQuestion(db, pid, 999, "x", OWNER), code("not_found"));
  assert.throws(() => answerQuestion(db, pid, q.id, "  ", OWNER), code("bad_request"));
});

test("questionsFromText: маркеры списка сняты, пустые строки и заголовки пропущены", () => {
  const { db, pid, planId } = setup();
  const qs = questionsFromText(db, pid, planId, "- Первый?\n\n# Заголовок\n2. Второй?", "lead");
  assert.equal(qs.length, 2);
  assert.deepEqual(
    qs.map((q) => [q.text, q.status, q.plan_id]),
    [
      ["Первый?", "open", planId],
      ["Второй?", "open", planId],
    ],
  );
  assert.equal(listQuestions(db, pid, "open").length, 2);
});

test("questionLines: разные маркеры", () => {
  assert.deepEqual(questionLines("* а\n+ б\n10) в\n  - г  \n-\n## раздел\nпросто строка\n-без пробела"), [
    "а",
    "б",
    "в",
    "г",
    "просто строка",
    "-без пробела",
  ]);
  assert.deepEqual(questionLines(""), []);
});

test("questionsFromText: чужой план — ничего не создано", () => {
  const { db, pid2, planId } = setup();
  assert.throws(() => questionsFromText(db, pid2, planId, "а?\nб?", "lead"), code("bad_request"));
  assert.equal(listQuestions(db, pid2).length, 0);
});
