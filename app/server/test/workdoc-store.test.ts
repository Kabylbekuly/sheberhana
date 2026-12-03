import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, KB_OWNER, WORK_DOC_INBOX_TITLE, userWho } from "@sheberhana/shared";
import type { DocVariant, Task } from "@sheberhana/shared";
import { BoardError } from "../src/core/errors.ts";
import { FILE_MIGRATIONS, MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { getPage, insertPage, insertVersion, listVersions } from "../src/db/kb.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import { createPage, getLivePage, trashPage } from "../src/kb/pages.ts";
import {
  docMargin,
  findLinkByPlan,
  getDocLink,
  insertDocLink,
  listLinksByStatus,
  listPageLinks,
  updateDocLink,
} from "../src/workdoc/links.ts";
import type { NewDocLink } from "../src/workdoc/links.ts";
import { createWorkDoc, ensureInbox, getWorkDoc, listWorkDocs, saveWorkDoc, whoName } from "../src/workdoc/store.ts";

const MIGRATION = "20261205-spr-54-server-work_doc";
const T0 = "2026-12-02 10:00";
const S0 = "2026-12-02 10:00:00";
const OWNER = { name: KB_OWNER, kind: "owner" as const };

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function rejects(fn: () => unknown, code: string, re?: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof BoardError, String(e));
    assert.equal(e.code, code);
    if (re) assert.match(e.message, re);
    return true;
  });
}

const VARIANT: DocVariant = { kind: "task", title: "Сделать экспорт", summary: "кнопка экспорта" };

function newLink(pid: number, pageId: number, extra: Partial<NewDocLink> = {}): NewDocLink {
  return {
    project_id: pid,
    page_id: pageId,
    kind: "task",
    status: "queued",
    author: KB_OWNER,
    excerpt: "Нужен экспорт в CSV",
    variant: VARIANT,
    ...extra,
  };
}

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: "Экспорт CSV",
    sprint: 54,
    area: "SERVER",
    priority: "P1",
    status: "review",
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

test("миграция на существующей базе: прежние страницы получают view='page', kb_versions не тронуты", () => {
  const db = openDb(":memory:", { migrationFiles: FILE_MIGRATIONS.filter((f) => f.name < MIGRATION) });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const page = insertPage(db, {
    project_id: pid,
    parent_id: null,
    kind: "free",
    title: "Старая",
    body: "v1",
    position: 0,
    author: KB_OWNER,
    author_kind: "owner",
    created: S0,
  });
  insertVersion(db, {
    page_id: page.id,
    version: 2,
    title: "Старая",
    kind: "free",
    body: "v2",
    author: "dev",
    author_kind: "agent",
    note: "",
    created: S0,
  });
  const versionsBefore = db.prepare("SELECT * FROM kb_versions ORDER BY page_id, version").all();
  assert.equal(versionsBefore.length, 2);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'doc_links'").get()!.n,
    0,
    "до миграции таблицы нет",
  );

  migrate(db, MIGRATIONS, FILE_MIGRATIONS);

  assert.equal(db.prepare("SELECT view FROM kb_pages WHERE id = ?").get(page.id)!.view, "page");
  assert.deepEqual(db.prepare("SELECT * FROM kb_versions ORDER BY page_id, version").all(), versionsBefore);
  assert.equal(getPage(db, page.id)!.title, "Старая", "toPage читает строку с новой колонкой");
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'doc_links' AND name LIKE 'doc_links_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.deepEqual(idx, ["doc_links_page", "doc_links_plan", "doc_links_status"]);
  assert.throws(() => db.prepare("UPDATE kb_pages SET view = 'other' WHERE id = ?").run(page.id), /CHECK/);
  rejects(() => getWorkDoc(db, pid, page.id), "not_found");
  db.close();
});

test("документ создаётся с view='doc' и не путается с обычной страницей", () => {
  const { db, pid, pid2 } = setup();
  const plain = createPage(db, pid, { title: "Обычная", kind: "free" }, OWNER);
  const doc = createWorkDoc(db, pid, "  План релиза  ", { name: userWho(1), kind: "owner" });

  assert.equal(doc.title, "План релиза");
  assert.equal(doc.version, 1);
  assert.equal(doc.updated_by, "user:1");
  assert.equal(db.prepare("SELECT view FROM kb_pages WHERE id = ?").get(doc.id)!.view, "doc");
  assert.equal(db.prepare("SELECT view FROM kb_pages WHERE id = ?").get(plain.id)!.view, "page");
  assert.equal(listVersions(db, doc.id).length, 1, "история версий — как у страницы");

  rejects(() => getWorkDoc(db, pid, plain.id), "not_found", /Документ/);
  rejects(() => getWorkDoc(db, pid2, doc.id), "not_found");
  rejects(() => getWorkDoc(db, pid, 9999), "not_found");
  assert.equal(getWorkDoc(db, pid, doc.id).id, doc.id);

  const list = listWorkDocs(db, pid);
  assert.deepEqual(
    list.map((d) => [d.id, d.title, d.links]),
    [[doc.id, "План релиза", 0]],
  );
  assert.deepEqual(listWorkDocs(db, pid2), []);

  rejects(() => createWorkDoc(db, pid, "   ", OWNER), "bad_request");
  db.close();
});

test("listWorkDocs: отрывок начала текста без якорей и разметки; задачи из абзацев — всего, в работе, готово", () => {
  const { db, pid } = setup();
  const doc = createWorkDoc(db, pid, "План", OWNER);
  const empty = createWorkDoc(db, pid, "Пустой", OWNER);
  saveWorkDoc(
    db,
    pid,
    doc.id,
    { body: "# Экспорт\n\nНужен **экспорт** в [CSV](http://x) <!--sheber:SPR-54-SERVER-A-->\n- task_id в имени файла", base_version: 1 },
    OWNER,
  );
  insertTask(db, mkTask(pid, "SPR-54-SERVER-A", { status: "work" }), "");
  insertTask(db, mkTask(pid, "SPR-54-SERVER-B", { status: "done" }), "");
  insertTask(db, mkTask(pid, "SPR-54-SERVER-C", { status: "new" }), "");
  for (const id of ["SPR-54-SERVER-A", "SPR-54-SERVER-B", "SPR-54-SERVER-C"]) {
    insertDocLink(db, newLink(pid, doc.id, { status: "created", task_id: id, anchor: id }));
  }
  // вторая связь на ту же задачу (дописали абзац) — задача считается один раз
  insertDocLink(db, newLink(pid, doc.id, { kind: "append", status: "created", task_id: "SPR-54-SERVER-B", anchor: "SPR-54-SERVER-B-2" }));
  const byId = new Map(listWorkDocs(db, pid).map((d) => [d.id, d]));
  assert.equal(byId.get(doc.id)!.excerpt, "Экспорт Нужен экспорт в CSV task_id в имени файла");
  assert.deepEqual(byId.get(doc.id)!.tasks, { total: 3, work: 1, done: 1 });
  assert.equal(byId.get(doc.id)!.links, 4);
  assert.equal(byId.get(empty.id)!.excerpt, "");
  assert.deepEqual(byId.get(empty.id)!.tasks, { total: 0, work: 0, done: 0 });
  // длинный текст режется по символам с многоточием
  const long = createWorkDoc(db, pid, "Длинный", OWNER);
  saveWorkDoc(db, pid, long.id, { body: "ё".repeat(500), base_version: 1 }, OWNER);
  const cut = listWorkDocs(db, pid).find((d) => d.id === long.id)!.excerpt;
  assert.equal(Array.from(cut).length, 240);
  assert.ok(cut.endsWith("…"));
  db.close();
});

test("whoName: user:<id> — имя человека, owner — имя владельца, прочее как есть", () => {
  const { db, pid } = setup();
  db.prepare("UPDATE users SET name = 'Алия' WHERE id = 1").run();
  assert.equal(whoName(db, "user:1"), "Алия");
  assert.equal(whoName(db, KB_OWNER), "Алия");
  assert.equal(whoName(db, "user:999"), "user:999", "нет такого человека — подпись");
  assert.equal(whoName(db, "senior-dev"), "senior-dev");

  const doc = createWorkDoc(db, pid, "Док", OWNER);
  assert.equal(doc.updated_by_name, "Алия");
  assert.equal(listWorkDocs(db, pid)[0]!.updated_by_name, "Алия");
  db.close();
});

test("ensureInbox создаёт «Входящие» один раз; после корзины — снова", () => {
  const { db, pid, pid2 } = setup();
  createPage(db, pid, { title: "Обычная", kind: "free" }, OWNER);

  const inbox = ensureInbox(db, pid);
  assert.ok(inbox);
  assert.equal(inbox.title, WORK_DOC_INBOX_TITLE);
  assert.equal(inbox.updated_by, KB_OWNER);
  assert.equal(ensureInbox(db, pid), null, "повтор ничего не создаёт");
  assert.equal(listWorkDocs(db, pid).length, 1);

  trashPage(db, pid, inbox.id, OWNER);
  assert.deepEqual(listWorkDocs(db, pid), [], "документ в корзине не в списке");
  rejects(() => getWorkDoc(db, pid, inbox.id), "not_found");
  const again = ensureInbox(db, pid);
  assert.ok(again);
  assert.notEqual(again.id, inbox.id);
  assert.equal(ensureInbox(db, pid), null);

  assert.ok(ensureInbox(db, pid2), "у другого проекта — свои «Входящие»");
  db.close();
});

test("ensureInbox: есть другой живой документ — не создаёт", () => {
  const { db, pid } = setup();
  createWorkDoc(db, pid, "Свой", OWNER);
  assert.equal(ensureInbox(db, pid), null);
  db.close();
});

test("saveWorkDoc: новая версия; устаревшая base_version — conflict; обычная страница — not_found", () => {
  const { db, pid, pid2 } = setup();
  const doc = createWorkDoc(db, pid, "Док", OWNER);
  const saved = saveWorkDoc(db, pid, doc.id, { body: "Абзац <!--sheber:link-1-->", base_version: 1 }, { name: "user:1", kind: "owner" });
  assert.equal(saved.version, 2);
  assert.equal(saved.body, "Абзац <!--sheber:link-1-->");
  assert.equal(saved.title, "Док");
  assert.equal(saved.updated_by, "user:1");

  const renamed = saveWorkDoc(db, pid, doc.id, { body: "x", base_version: 2, title: "Новое" }, OWNER);
  assert.equal(renamed.title, "Новое");
  assert.equal(renamed.version, 3);

  rejects(() => saveWorkDoc(db, pid, doc.id, { body: "y", base_version: 2 }, OWNER), "conflict", /версия 3/);
  assert.equal(getWorkDoc(db, pid, doc.id).body, "x", "конфликт ничего не записал");

  const plain = createPage(db, pid, { title: "Обычная", kind: "free" }, OWNER);
  rejects(() => saveWorkDoc(db, pid, plain.id, { body: "y", base_version: 1 }, OWNER), "not_found");
  assert.equal(getLivePage(db, pid, plain.id).version, 1);
  rejects(() => saveWorkDoc(db, pid2, doc.id, { body: "y", base_version: 3 }, OWNER), "not_found");
  db.close();
});

test("связь: вставка с ключом link-<id>, проверка схемой и проекта страницы", () => {
  const { db, pid, pid2 } = setup();
  const doc = createWorkDoc(db, pid, "Док", OWNER);
  const doc2 = createWorkDoc(db, pid2, "Чужой", OWNER);

  const a = insertDocLink(db, newLink(pid, doc.id, { author: "user:1" }));
  assert.equal(a.anchor, `link-${a.id}`);
  assert.equal(a.plan_id, null);
  assert.equal(a.task_id, null);
  assert.equal(a.error, null);
  assert.deepEqual(a.variant, VARIANT);
  assert.equal(a.author_name, whoName(db, "user:1"));
  assert.equal(db.prepare("SELECT error FROM doc_links WHERE id = ?").get(a.id)!.error, "");

  const b = insertDocLink(db, newLink(pid, doc.id, { anchor: "SPR-1-WEB-A", kind: "append", status: "created", task_id: "SPR-1-WEB-A" }));
  assert.equal(b.anchor, "SPR-1-WEB-A");

  rejects(() => insertDocLink(db, newLink(pid, doc2.id)), "not_found", /Страница/);
  rejects(() => insertDocLink(db, newLink(pid, doc.id, { anchor: "плохой ключ" })), "bad_request");
  rejects(
    () => insertDocLink(db, newLink(pid, doc.id, { variant: { kind: "append", title: "x", summary: "" } })),
    "bad_request",
    /task_id/,
  );
  const foreignPlan = insertPlan(db, { goal: "цель", engine: "claude", max_turns: 10, created: S0, project_id: pid2 });
  rejects(() => insertDocLink(db, newLink(pid, doc.id, { plan_id: foreignPlan.id })), "bad_request", /План/);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM doc_links").get()!.n), 2, "отказы ничего не записали");

  assert.deepEqual(
    listPageLinks(db, pid, doc.id).map((l) => l.id),
    [a.id, b.id],
  );
  assert.deepEqual(listPageLinks(db, pid2, doc.id), [], "чужой проект не видит связи");
  assert.equal(listWorkDocs(db, pid)[0]!.links, 2);
  db.close();
});

test("связь: обновление только в своём проекте, по схеме; поиск по плану и статусам", () => {
  const { db, pid, pid2 } = setup();
  const doc = createWorkDoc(db, pid, "Док", OWNER);
  const doc2 = createWorkDoc(db, pid2, "Чужой", OWNER);
  const a = insertDocLink(db, newLink(pid, doc.id));
  const other = insertDocLink(db, newLink(pid2, doc2.id, { status: "planning" }));
  const c = insertDocLink(db, newLink(pid, doc.id, { status: "failed", error: "лимит" }));
  assert.equal(c.error, "лимит");

  rejects(() => updateDocLink(db, pid2, a.id, { status: "failed" }), "not_found");
  rejects(() => getDocLink(db, pid2, a.id), "not_found");
  assert.equal(getDocLink(db, pid, a.id).status, "queued", "чужой проект не обновил связь");

  const plan = insertPlan(db, { goal: "цель", engine: "claude", max_turns: 10, created: S0, project_id: pid });
  const planned = updateDocLink(db, pid, a.id, { status: "planning", plan_id: plan.id });
  assert.equal(planned.status, "planning");
  assert.equal(planned.plan_id, plan.id);
  assert.equal(findLinkByPlan(db, plan.id)!.id, a.id);
  assert.equal(findLinkByPlan(db, 9999), undefined);

  rejects(() => updateDocLink(db, pid, a.id, { status: "done" as never }), "bad_request");
  rejects(() => updateDocLink(db, pid, a.id, { anchor: "<b>" }), "bad_request");
  const foreignPlan = insertPlan(db, { goal: "цель", engine: "claude", max_turns: 10, created: S0, project_id: pid2 });
  rejects(() => updateDocLink(db, pid, a.id, { plan_id: foreignPlan.id }), "bad_request", /План/);
  assert.equal(getDocLink(db, pid, a.id).plan_id, plan.id);

  const cleared = updateDocLink(db, pid, c.id, { status: "queued", error: null });
  assert.equal(cleared.error, null);

  assert.deepEqual(
    listLinksByStatus(db, ["queued", "planning"]).map((l) => l.id),
    [a.id, other.id, c.id],
  );
  assert.deepEqual(
    listLinksByStatus(db, ["queued", "planning"], pid).map((l) => l.id),
    [a.id, c.id],
  );
  assert.deepEqual(listLinksByStatus(db, []), []);

  // удаление плана — ссылка обнуляется (SET NULL)
  db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
  assert.equal(getDocLink(db, pid, a.id).plan_id, null);
  db.close();
});

test("связь с битым вариантом пропускается в списках и не роняет их", (t) => {
  const { db, pid } = setup();
  const doc = createWorkDoc(db, pid, "Док", OWNER);
  const good = insertDocLink(db, newLink(pid, doc.id));
  const bad = insertDocLink(db, newLink(pid, doc.id));
  db.prepare("UPDATE doc_links SET variant = '{not json' WHERE id = ?").run(bad.id);
  const logged: string[] = [];
  t.mock.method(console, "error", (msg: string) => logged.push(msg));

  assert.deepEqual(
    listPageLinks(db, pid, doc.id).map((l) => l.id),
    [good.id],
  );
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, new RegExp(`№${bad.id}`));
  rejects(() => getDocLink(db, pid, bad.id), "not_found");
  db.close();
});

test("docMargin подставляет задачу по task_id своего проекта", () => {
  const { db, pid, pid2 } = setup();
  const doc = createWorkDoc(db, pid, "Док", OWNER);
  insertTask(db, mkTask(pid, "SPR-54-SERVER-A", { owner: "auto-1" }), "");
  insertTask(db, mkTask(pid2, "SPR-54-SERVER-B"), "");
  const a = insertDocLink(db, newLink(pid, doc.id, { status: "created", task_id: "SPR-54-SERVER-A", anchor: "SPR-54-SERVER-A" }));
  const b = insertDocLink(db, newLink(pid, doc.id));
  const c = insertDocLink(db, newLink(pid, doc.id, { status: "created", task_id: "SPR-54-SERVER-B" }));

  const margin = docMargin(db, pid, doc.id);
  assert.deepEqual(
    margin.links.map((l) => [l.id, l.task]),
    [
      [a.id, { id: "SPR-54-SERVER-A", title: "Экспорт CSV", status: "review", owner: "auto-1" }],
      [b.id, null],
      [c.id, null],
    ],
  );
  assert.deepEqual(docMargin(db, pid2, doc.id).links, []);
  db.close();
});

test("удаление страницы и проекта каскадом удаляет связи", () => {
  const { db, pid, pid2 } = setup();
  const doc = createWorkDoc(db, pid, "Док", OWNER);
  const keep = createWorkDoc(db, pid, "Оставить", OWNER);
  insertDocLink(db, newLink(pid, doc.id));
  insertDocLink(db, newLink(pid, doc.id));
  const kept = insertDocLink(db, newLink(pid, keep.id));
  const doc2 = createWorkDoc(db, pid2, "Чужой", OWNER);
  insertDocLink(db, newLink(pid2, doc2.id));

  db.prepare("DELETE FROM kb_pages WHERE id = ?").run(doc.id);
  assert.deepEqual(
    db.prepare("SELECT id FROM doc_links WHERE project_id = ? ORDER BY id").all(pid).map((r) => Number(r.id)),
    [kept.id],
  );
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid2);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM doc_links WHERE project_id = ?").get(pid2)!.n), 0);
  db.close();
});
