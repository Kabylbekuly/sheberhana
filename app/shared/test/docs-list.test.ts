import { test } from "node:test";
import assert from "node:assert/strict";
import { DocEntrySchema, DocEntryViewSchema, WORK_DOC_PREVIEW_MAX } from "../src/index.ts";

const BASE = {
  id: 7,
  project_id: 1,
  parent_id: null,
  title: "Архитектура",
  view: "page",
  kind: "free",
  position: 0,
  version: 3,
  updated: "2026-12-03 10:00:00",
  updated_by: "owner",
  updated_by_name: "Алия",
  excerpt: "Начало",
  links: 0,
  tasks: { total: 0, work: 0, done: 0 },
};

test("DocEntryView: только doc и page", () => {
  assert.deepEqual(DocEntryViewSchema.options, ["doc", "page"]);
  assert.equal(DocEntryViewSchema.safeParse("trash").success, false);
});

test("DocEntry: страница БЗ и документ проходят, вид и kind сохраняются", () => {
  const page = DocEntrySchema.parse({ ...BASE, kind: "requirements" });
  assert.equal(page.view, "page");
  assert.equal(page.kind, "requirements");
  const doc = DocEntrySchema.parse({ ...BASE, view: "doc", parent_id: 3, links: 2, tasks: { total: 2, work: 1, done: 1 } });
  assert.equal(doc.view, "doc");
  assert.equal(doc.parent_id, 3);
  assert.deepEqual(doc.tasks, { total: 2, work: 1, done: 1 });
});

test("DocEntry: отрывок и задачи по умолчанию", () => {
  const { excerpt: _e, tasks: _t, ...rest } = BASE;
  const e = DocEntrySchema.parse(rest);
  assert.equal(e.excerpt, "");
  assert.deepEqual(e.tasks, { total: 0, work: 0, done: 0 });
});

test("DocEntry: отказ на неизвестный вид, kind, длинный отрывок, отрицательный счётчик, пустое название", () => {
  assert.equal(DocEntrySchema.safeParse({ ...BASE, view: "folder" }).success, false);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, kind: "doc" }).success, false);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, excerpt: "я".repeat(WORK_DOC_PREVIEW_MAX + 1) }).success, false);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, excerpt: "я".repeat(WORK_DOC_PREVIEW_MAX) }).success, true);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, links: -1 }).success, false);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, tasks: { total: 1, work: -1, done: 0 } }).success, false);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, title: "" }).success, false);
  assert.equal(DocEntrySchema.safeParse({ ...BASE, updated: "2026-12-03 10:00" }).success, false);
});
