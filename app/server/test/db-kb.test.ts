import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan, listPlans } from "../src/db/plans.ts";
import {
  answerQuestionRow,
  countOpenQuestions,
  getPage,
  getProposal,
  getQuestion,
  getVersion,
  insertPage,
  insertProposal,
  insertQuestion,
  insertVersion,
  listPages,
  listProposals,
  listQuestions,
  listVersions,
  setProposalStatus,
  updatePageRow,
} from "../src/db/kb.ts";
import type { NewKbPage } from "../src/db/kb.ts";

const T0 = "2026-11-26 10:00";
const S0 = "2026-11-26 10:00:00";
const S1 = "2026-11-26 10:05:00";

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function newPage(pid: number, extra: Partial<NewKbPage> = {}): NewKbPage {
  return {
    project_id: pid,
    parent_id: null,
    kind: "free",
    title: "Страница",
    body: "Текст",
    position: 0,
    author: KB_OWNER,
    author_kind: "owner",
    created: S0,
    ...extra,
  };
}

const planBase = { goal: "цель", engine: "claude", max_turns: 100, created: S0 };

function count(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
}

test("plans.kind: по умолчанию tasks, можно kb_draft", () => {
  const { db, pid, pid2 } = setup();
  const p = insertPlan(db, { ...planBase, project_id: pid });
  assert.equal(p.kind, "tasks");
  const d = insertPlan(db, { ...planBase, project_id: pid2, kind: "kb_draft" });
  assert.equal(d.kind, "kb_draft");
  assert.equal(listPlans(db, pid2)[0]!.kind, "kb_draft");
  db.close();
});

test("insertPage создаёт страницу и версию 1", () => {
  const { db, pid } = setup();
  const p = insertPage(db, newPage(pid, { kind: "overview", title: "Что строим", body: "<!-- x -->", note: "старт" }));
  assert.deepEqual(p, {
    id: p.id,
    project_id: pid,
    parent_id: null,
    kind: "overview",
    title: "Что строим",
    body: "<!-- x -->",
    position: 0,
    version: 1,
    updated_by: KB_OWNER,
    updated_by_kind: "owner",
    deleted: null,
    created: S0,
    updated: S0,
    role: null,
    sources: [],
  });
  assert.deepEqual(getPage(db, p.id), p);
  assert.equal(getPage(db, 999), undefined);
  assert.deepEqual(getVersion(db, p.id, 1), {
    page_id: p.id,
    version: 1,
    title: "Что строим",
    kind: "overview",
    body: "<!-- x -->",
    author: KB_OWNER,
    author_kind: "owner",
    note: "старт",
    created: S0,
  });
  assert.equal(getVersion(db, p.id, 2), undefined);
  db.close();
});

test("insertPage в одной транзакции: ошибка — ни страницы, ни версии", () => {
  const { db, pid } = setup();
  assert.throws(() => insertPage(db, newPage(pid, { author_kind: "bot" as never })), /CHECK/);
  assert.equal(count(db, "kb_pages"), 0);
  assert.equal(count(db, "kb_versions"), 0);
  // Сбой на вставке версии откатывает и страницу.
  db.exec("CREATE TRIGGER fail_version BEFORE INSERT ON kb_versions BEGIN SELECT RAISE(ABORT, 'нет версии'); END");
  assert.throws(() => insertPage(db, newPage(pid)), /нет версии/);
  assert.equal(count(db, "kb_pages"), 0);
  db.close();
});

test("listPages: порядок, без удалённых и с ними, только свой проект", () => {
  const { db, pid, pid2 } = setup();
  const root2 = insertPage(db, newPage(pid, { title: "B", position: 1 }));
  const root1 = insertPage(db, newPage(pid, { title: "A", position: 0 }));
  const child = insertPage(db, newPage(pid, { title: "C", parent_id: root1.id }));
  const gone = insertPage(db, newPage(pid, { title: "D", position: 2 }));
  insertPage(db, newPage(pid2, { title: "Чужая" }));
  updatePageRow(db, gone.id, { deleted: S1, updated: S1 });

  assert.deepEqual(
    listPages(db, pid, { deleted: false }).map((p) => p.title),
    [root1.title, root2.title, child.title],
  );
  assert.deepEqual(
    listPages(db, pid, { deleted: true }).map((p) => p.title),
    ["A", "B", "D", "C"],
  );
  assert.equal(getPage(db, gone.id)!.deleted, S1);
  assert.deepEqual(listPages(db, pid2, { deleted: true }).map((p) => p.title), ["Чужая"]);
  db.close();
});

test("updatePageRow пишет поля как есть; insertVersion / listVersions", () => {
  const { db, pid } = setup();
  const parent = insertPage(db, newPage(pid));
  const p = insertPage(db, newPage(pid, { title: "Старое" }));
  const upd = updatePageRow(db, p.id, {
    title: "Новое",
    body: "Новый текст",
    kind: "decisions",
    parent_id: parent.id,
    position: 3,
    version: 2,
    updated_by: "lead",
    updated_by_kind: "agent",
    updated: S1,
  });
  assert.equal(upd.title, "Новое");
  assert.equal(upd.body, "Новый текст");
  assert.equal(upd.kind, "decisions");
  assert.equal(upd.parent_id, parent.id);
  assert.equal(upd.position, 3);
  assert.equal(upd.version, 2);
  assert.equal(upd.updated_by, "lead");
  assert.equal(upd.updated_by_kind, "agent");
  assert.equal(upd.updated, S1);
  assert.equal(upd.created, S0);
  const rs = updatePageRow(db, p.id, { role: "architect", sources: ["a/b"] });
  assert.equal(rs.role, "architect");
  assert.deepEqual(rs.sources, ["a/b"]);
  assert.equal(updatePageRow(db, p.id, { parent_id: null }).parent_id, null);
  assert.deepEqual(updatePageRow(db, p.id, {}), getPage(db, p.id));
  assert.throws(() => updatePageRow(db, 999, { title: "x" }), /не найдена/);

  insertVersion(db, {
    page_id: p.id,
    version: 2,
    title: "Новое",
    kind: "decisions",
    body: "Новый текст",
    author: "lead",
    author_kind: "agent",
    note: "по плану 1",
    created: S1,
  });
  const list = listVersions(db, p.id);
  assert.deepEqual(
    list.map((v) => [v.version, v.author, v.note]),
    [
      [2, "lead", "по плану 1"],
      [1, KB_OWNER, ""],
    ],
  );
  assert.ok(!("body" in list[0]!));
  assert.equal(getVersion(db, p.id, 2)!.body, "Новый текст");
  assert.throws(
    () =>
      insertVersion(db, {
        page_id: p.id, version: 2, title: "x", kind: "free", body: "", author: "a", author_kind: "agent", note: "", created: S1,
      }),
    /UNIQUE/,
  );
  db.close();
});

test("удаление страницы: версии каскадом, дети и вопросы теряют ссылку", () => {
  const { db, pid } = setup();
  const parent = insertPage(db, newPage(pid));
  const child = insertPage(db, newPage(pid, { parent_id: parent.id }));
  const q = insertQuestion(db, { project_id: pid, page_id: parent.id, plan_id: null, text: "?", asked_by: KB_OWNER, created: S0 });
  db.prepare("DELETE FROM kb_pages WHERE id = ?").run(parent.id);
  assert.deepEqual(listVersions(db, parent.id), []);
  assert.equal(getPage(db, child.id)!.parent_id, null);
  assert.equal(getQuestion(db, q.id)!.page_id, null);
  db.close();
});

test("предложения: вставка, список плана, статус", () => {
  const { db, pid } = setup();
  const plan = insertPlan(db, { ...planBase, project_id: pid, kind: "kb_draft" });
  const page = insertPage(db, newPage(pid));
  const a = insertProposal(db, {
    project_id: pid,
    plan_id: plan.id,
    page_id: null,
    file: "overview.md",
    title: "Что строим",
    kind: "overview",
    parent_id: null,
    body: "Новое",
    base_version: null,
    created: S0,
  });
  assert.deepEqual(a, {
    id: a.id,
    project_id: pid,
    plan_id: plan.id,
    page_id: null,
    file: "overview.md",
    title: "Что строим",
    kind: "overview",
    parent_id: null,
    body: "Новое",
    base_version: null,
    status: "pending",
    created: S0,
    decided: null,
  });
  const b = insertProposal(db, {
    project_id: pid,
    plan_id: plan.id,
    page_id: page.id,
    file: "page.md",
    title: "Страница",
    kind: "free",
    parent_id: page.id,
    body: "Правка",
    base_version: 1,
    created: S0,
  });
  assert.equal(b.page_id, page.id);
  assert.equal(b.base_version, 1);
  assert.deepEqual(getProposal(db, a.id), a);
  assert.equal(getProposal(db, 999), undefined);
  assert.deepEqual(listProposals(db, plan.id).map((p) => p.id), [a.id, b.id]);
  assert.deepEqual(listProposals(db, 999), []);

  const acc = setProposalStatus(db, b.id, "accepted", S1);
  assert.equal(acc.status, "accepted");
  assert.equal(acc.decided, S1);
  assert.equal(setProposalStatus(db, b.id, "pending", null).decided, null);
  assert.throws(() => setProposalStatus(db, 999, "rejected", S1), /не найдено/);
  assert.throws(() => db.prepare("UPDATE kb_proposals SET status = 'x' WHERE id = ?").run(a.id), /CHECK/);

  db.prepare("DELETE FROM kb_pages WHERE id = ?").run(page.id);
  assert.equal(getProposal(db, b.id)!.page_id, null);
  db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
  assert.equal(count(db, "kb_proposals"), 0);
  db.close();
});

test("вопросы: вставка, список, ответ, счётчик открытых", () => {
  const { db, pid, pid2 } = setup();
  const plan = insertPlan(db, { ...planBase, project_id: pid });
  const q1 = insertQuestion(db, { project_id: pid, page_id: null, plan_id: plan.id, text: "Для кого?", asked_by: "lead", created: S0 });
  const q2 = insertQuestion(db, { project_id: pid, page_id: null, plan_id: null, text: "Срок?", asked_by: KB_OWNER, created: S0 });
  insertQuestion(db, { project_id: pid2, page_id: null, plan_id: null, text: "Чужой", asked_by: KB_OWNER, created: S0 });
  assert.deepEqual(q1, {
    id: q1.id,
    project_id: pid,
    page_id: null,
    plan_id: plan.id,
    text: "Для кого?",
    asked_by: "lead",
    status: "open",
    answer: "",
    answered_by: null,
    answered: null,
    created: S0,
  });
  assert.deepEqual(getQuestion(db, q1.id), q1);
  assert.equal(getQuestion(db, 999), undefined);
  assert.equal(countOpenQuestions(db, pid), 2);

  const ans = answerQuestionRow(db, q1.id, { answer: "Для команд", answered_by: KB_OWNER, answered: S1 });
  assert.equal(ans.status, "answered");
  assert.equal(ans.answer, "Для команд");
  assert.equal(ans.answered_by, KB_OWNER);
  assert.equal(ans.answered, S1);
  assert.throws(() => answerQuestionRow(db, 999, { answer: "x", answered_by: "x", answered: S1 }), /не найден/);

  assert.equal(countOpenQuestions(db, pid), 1);
  assert.equal(countOpenQuestions(db, pid2), 1);
  assert.deepEqual(listQuestions(db, pid).map((q) => q.id), [q1.id, q2.id]);
  assert.deepEqual(listQuestions(db, pid, "open").map((q) => q.id), [q2.id]);
  assert.deepEqual(listQuestions(db, pid, "answered").map((q) => q.id), [q1.id]);

  db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
  assert.equal(getQuestion(db, q1.id)!.plan_id, null);
  db.close();
});

test("удаление проекта удаляет страницы, версии, предложения и вопросы", () => {
  const { db, pid, pid2 } = setup();
  const plan = insertPlan(db, { ...planBase, project_id: pid, kind: "kb_draft" });
  const page = insertPage(db, newPage(pid));
  insertProposal(db, {
    project_id: pid, plan_id: plan.id, page_id: page.id, file: "a.md", title: "A", kind: "free",
    parent_id: null, body: "", base_version: 1, created: S0,
  });
  insertQuestion(db, { project_id: pid, page_id: page.id, plan_id: plan.id, text: "?", asked_by: "lead", created: S0 });
  const keep = insertPage(db, newPage(pid2));

  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal(getPage(db, page.id), undefined);
  assert.deepEqual(listVersions(db, page.id), []);
  assert.equal(count(db, "kb_proposals"), 0);
  assert.equal(count(db, "kb_questions"), 0);
  assert.deepEqual(getPage(db, keep.id), keep);
  assert.equal(listVersions(db, keep.id).length, 1);
  db.close();
});
