import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateKbPageSchema, CreateProjectSchema, DocEntrySchema, KB_OWNER } from "@sheberhana/shared";
import type { DocVariant, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import { createPage, trashPage } from "../src/kb/pages.ts";
import { listDocEntries } from "../src/workdoc/entries.ts";
import { failQueuedPageLinks, getDocLink, insertDocLink, listLinksByStatus } from "../src/workdoc/links.ts";
import type { NewDocLink } from "../src/workdoc/links.ts";
import { createWorkDoc, saveWorkDoc } from "../src/workdoc/store.ts";

const T0 = "2026-12-03 10:00";
const OWNER = { name: KB_OWNER, kind: "owner" as const };
const VARIANT: DocVariant = { kind: "task", title: "Экспорт", summary: "кнопка" };

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function newLink(pid: number, pageId: number, extra: Partial<NewDocLink> = {}): NewDocLink {
  return { project_id: pid, page_id: pageId, kind: "task", status: "queued", author: KB_OWNER, excerpt: "абзац", variant: VARIANT, ...extra };
}

function mkTask(pid: number, id: string, status: Task["status"]): Task {
  return {
    id,
    project_id: pid,
    title: "Задача",
    sprint: 61,
    area: "SERVER",
    priority: "P1",
    status,
    branch: `task/${id}`,
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
  } as Task;
}

test("listDocEntries: документы и страницы БЗ вместе по id, с видом и kind; корзина и чужой проект не попадают", () => {
  const { db, pid, pid2 } = setup();
  const req = createPage(db, pid, CreateKbPageSchema.parse({ title: "Требования", kind: "requirements", body: "## Что\n\n**Нужно** всё" }), OWNER);
  const doc = createWorkDoc(db, pid, "План", OWNER);
  const child = createPage(db, pid, CreateKbPageSchema.parse({ title: "Подстраница", parent_id: req.id }), OWNER);
  const gone = createPage(db, pid, CreateKbPageSchema.parse({ title: "Старое" }), OWNER);
  trashPage(db, pid, gone.id, OWNER);
  const goneDoc = createWorkDoc(db, pid, "Удалённый документ", OWNER);
  trashPage(db, pid, goneDoc.id, OWNER);
  createWorkDoc(db, pid2, "Чужой документ", OWNER);
  createPage(db, pid2, CreateKbPageSchema.parse({ title: "Чужая страница" }), OWNER);

  const list = listDocEntries(db, pid);
  DocEntrySchema.array().parse(list);
  assert.deepEqual(
    list.map((e) => [e.id, e.title, e.view, e.kind, e.parent_id]),
    [
      [req.id, "Требования", "page", "requirements", null],
      [doc.id, "План", "doc", "free", null],
      [child.id, "Подстраница", "page", "free", req.id],
    ],
  );
  const first = list[0]!;
  assert.equal(first.excerpt, "Что Нужно всё");
  assert.equal(first.project_id, pid);
  assert.equal(first.updated_by, KB_OWNER);
  assert.equal(typeof first.updated_by_name, "string");
  assert.ok(first.updated_by_name.length > 0);
  assert.deepEqual(listDocEntries(db, 999), []);
  db.close();
});

test("listDocEntries: счётчики связей и задач у документа (задача по двум связям — один раз)", () => {
  const { db, pid } = setup();
  const doc = createWorkDoc(db, pid, "План", OWNER);
  saveWorkDoc(db, pid, doc.id, { body: "Абзац <!--sheber:SPR-61-SERVER-A-->", base_version: 1 }, OWNER);
  insertTask(db, mkTask(pid, "SPR-61-SERVER-A", "review"), "");
  insertTask(db, mkTask(pid, "SPR-61-SERVER-B", "old"), "");
  insertTask(db, mkTask(pid, "SPR-61-SERVER-C", "new"), "");
  for (const id of ["SPR-61-SERVER-A", "SPR-61-SERVER-B", "SPR-61-SERVER-C"]) {
    insertDocLink(db, newLink(pid, doc.id, { status: "created", task_id: id, anchor: id }));
  }
  insertDocLink(db, newLink(pid, doc.id, { kind: "append", status: "created", task_id: "SPR-61-SERVER-A", anchor: "SPR-61-SERVER-A-2" }));
  insertDocLink(db, newLink(pid, doc.id));
  const page = createPage(db, pid, CreateKbPageSchema.parse({ title: "Страница" }), OWNER);

  const byId = new Map(listDocEntries(db, pid).map((e) => [e.id, e]));
  assert.equal(byId.get(doc.id)!.links, 5);
  assert.deepEqual(byId.get(doc.id)!.tasks, { total: 3, work: 1, done: 1 });
  assert.equal(byId.get(doc.id)!.excerpt, "Абзац");
  assert.equal(byId.get(page.id)!.links, 0);
  assert.deepEqual(byId.get(page.id)!.tasks, { total: 0, work: 0, done: 0 });
  db.close();
});

test("listDocEntries: битая строка пропускается с записью в лог", (t) => {
  const { db, pid } = setup();
  const ok = createWorkDoc(db, pid, "Хороший", OWNER);
  const bad = createPage(db, pid, CreateKbPageSchema.parse({ title: "Битая" }), OWNER);
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare("UPDATE kb_pages SET kind = 'unknown' WHERE id = ?").run(bad.id);
  const logged: string[] = [];
  t.mock.method(console, "error", (msg: unknown) => logged.push(String(msg)));
  assert.deepEqual(
    listDocEntries(db, pid).map((e) => e.id),
    [ok.id],
  );
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, new RegExp(`№${bad.id}`));
  db.close();
});

test("failQueuedPageLinks: только queued своей страницы и проекта → failed с текстом; повтор — пусто", () => {
  const { db, pid, pid2 } = setup();
  const doc = createWorkDoc(db, pid, "План", OWNER);
  const other = createWorkDoc(db, pid, "Другой", OWNER);
  const foreign = createWorkDoc(db, pid2, "Чужой", OWNER);
  const q1 = insertDocLink(db, newLink(pid, doc.id));
  const q2 = insertDocLink(db, newLink(pid, doc.id));
  const planning = insertDocLink(db, newLink(pid, doc.id, { status: "planning" }));
  const created = insertDocLink(db, newLink(pid, doc.id, { status: "created", task_id: "SPR-1-A", anchor: "SPR-1-A" }));
  const otherQ = insertDocLink(db, newLink(pid, other.id));
  const foreignQ = insertDocLink(db, newLink(pid2, foreign.id));

  // чужой проект с id чужой страницы — ничего
  assert.deepEqual(failQueuedPageLinks(db, pid, foreign.id, "x"), []);
  assert.equal(getDocLink(db, pid2, foreignQ.id).status, "queued");

  const failed = failQueuedPageLinks(db, pid, doc.id, "документ в корзине");
  assert.deepEqual(
    failed.map((l) => [l.id, l.status, l.error]),
    [
      [q1.id, "failed", "документ в корзине"],
      [q2.id, "failed", "документ в корзине"],
    ],
  );
  assert.equal(getDocLink(db, pid, planning.id).status, "planning");
  assert.equal(getDocLink(db, pid, created.id).status, "created");
  assert.equal(getDocLink(db, pid, otherQ.id).status, "queued");
  assert.deepEqual(
    listLinksByStatus(db, ["queued"], pid).map((l) => l.id),
    [otherQ.id],
  );
  assert.deepEqual(failQueuedPageLinks(db, pid, doc.id, "документ в корзине"), []);
  db.close();
});
