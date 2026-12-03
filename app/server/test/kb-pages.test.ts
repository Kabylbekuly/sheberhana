import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, KB_MAX_DEPTH, KB_OWNER, KB_STARTER_PAGES, kbStarterBody } from "@sheberhana/shared";
import type { KbPage } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getPage, getVersion, insertQuestion, listVersions, updatePageRow } from "../src/db/kb.ts";
import { BoardError } from "../src/core/errors.ts";
import {
  createPage,
  getLivePage,
  kbTree,
  listTrash,
  restorePage,
  revertPage,
  searchPages,
  trashPage,
  updatePage,
} from "../src/kb/pages.ts";
import { ensureStarterPages } from "../src/kb/starter.ts";

const OWNER = { name: KB_OWNER, kind: "owner" as const };
const LEAD = { name: "lead", kind: "agent" as const };
const T0 = "2026-11-26 10:00";

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function code(c: string) {
  return (e: unknown) => e instanceof BoardError && e.code === c;
}

function page(db: DatabaseSync, pid: number, title: string, parent_id: number | null = null, body = ""): KbPage {
  return createPage(db, pid, { title, kind: "free", parent_id, body }, OWNER);
}

function children(db: DatabaseSync, pid: number, parent: number | null): string[] {
  return kbTree(db, pid)
    .pages.filter((p) => p.parent_id === parent)
    .sort((a, b) => a.position - b.position)
    .map((p) => `${p.title}:${p.position}`);
}

// --- создание

test("createPage: версия 1, в конец среди соседей, с position — на место", () => {
  const { db, pid } = setup();
  const a = page(db, pid, "А");
  const b = page(db, pid, "Б");
  assert.equal(a.version, 1);
  assert.equal(a.position, 0);
  assert.equal(b.position, 1);
  assert.equal(listVersions(db, a.id).length, 1);
  createPage(db, pid, { title: "В", kind: "free", position: 0 }, OWNER);
  assert.deepEqual(children(db, pid, null), ["В:0", "А:1", "Б:2"]);
});

test("createPage: родитель — живая страница своего проекта, глубина не больше шести", () => {
  const { db, pid, pid2 } = setup();
  const l1 = page(db, pid, "1");
  let last = l1;
  for (let i = 2; i <= 6; i++) last = page(db, pid, String(i), last.id);
  assert.equal(KB_MAX_DEPTH, 6);
  assert.throws(() => page(db, pid, "7", last.id), code("bad_request"));
  assert.throws(() => page(db, pid2, "x", l1.id), code("bad_request"));
  assert.throws(() => page(db, pid, "x", 999), code("bad_request"));
  const dead = page(db, pid, "мёртвая");
  trashPage(db, pid, dead.id, OWNER);
  assert.throws(() => page(db, pid, "x", dead.id), code("bad_request"));
});

test("getLivePage: чужой проект, нет страницы, корзина — not_found", () => {
  const { db, pid, pid2 } = setup();
  const a = page(db, pid, "А");
  assert.equal(getLivePage(db, pid, a.id).id, a.id);
  assert.throws(() => getLivePage(db, pid2, a.id), code("not_found"));
  assert.throws(() => getLivePage(db, pid, 999), code("not_found"));
  trashPage(db, pid, a.id, OWNER);
  assert.throws(() => getLivePage(db, pid, a.id), code("not_found"));
});

// --- правка и версии

test("updatePage: заголовок и тело дают новую версию с автором; перенос — нет", () => {
  const { db, pid } = setup();
  const a = page(db, pid, "А", null, "старый");
  const parent = page(db, pid, "Родитель");
  const v2 = updatePage(db, pid, a.id, { body: "новый", note: "уточнил" }, LEAD);
  assert.equal(v2.version, 2);
  assert.equal(v2.body, "новый");
  assert.equal(v2.updated_by, "lead");
  assert.equal(v2.updated_by_kind, "agent");
  const ver = getVersion(db, a.id, 2)!;
  assert.equal(ver.author, "lead");
  assert.equal(ver.author_kind, "agent");
  assert.equal(ver.note, "уточнил");
  assert.equal(ver.body, "новый");

  const v3 = updatePage(db, pid, a.id, { title: "А2" }, OWNER);
  assert.equal(v3.version, 3);
  assert.equal(getVersion(db, a.id, 3)!.author_kind, "owner");

  const moved = updatePage(db, pid, a.id, { parent_id: parent.id }, OWNER);
  assert.equal(moved.parent_id, parent.id);
  assert.equal(moved.version, 3);
  assert.equal(listVersions(db, a.id).length, 3);

  const same = updatePage(db, pid, a.id, { title: "А2" }, OWNER);
  assert.equal(same.version, 3);
});

test("updatePage: устаревший base_version — conflict, страница не изменилась", () => {
  const { db, pid } = setup();
  const a = page(db, pid, "А", null, "текст");
  updatePage(db, pid, a.id, { body: "v2" }, LEAD);
  assert.throws(
    () => updatePage(db, pid, a.id, { body: "моё", base_version: 1 }, OWNER),
    (e: unknown) => e instanceof BoardError && e.code === "conflict" && /версия 2/.test(e.message),
  );
  const now = getPage(db, a.id)!;
  assert.equal(now.body, "v2");
  assert.equal(now.version, 2);
  assert.equal(listVersions(db, a.id).length, 2);
  assert.equal(updatePage(db, pid, a.id, { body: "моё", base_version: 2 }, OWNER).version, 3);
});

test("updatePage: страница в корзине — conflict; чужая — not_found", () => {
  const { db, pid, pid2 } = setup();
  const a = page(db, pid, "А");
  assert.throws(() => updatePage(db, pid2, a.id, { title: "x" }, OWNER), code("not_found"));
  trashPage(db, pid, a.id, OWNER);
  assert.throws(() => updatePage(db, pid, a.id, { title: "x" }, OWNER), code("conflict"));
});

test("перенос в себя или в потомка — bad_request; глубина 7 — bad_request", () => {
  const { db, pid } = setup();
  const l1 = page(db, pid, "1");
  const l2 = page(db, pid, "2", l1.id);
  const l3 = page(db, pid, "3", l2.id);
  const l4 = page(db, pid, "4", l3.id);
  const l5 = page(db, pid, "5", l4.id);
  const l6 = page(db, pid, "6", l5.id);
  assert.equal(l6.parent_id, l5.id, "шесть уровней — можно");
  assert.throws(() => page(db, pid, "7", l6.id), code("bad_request"));
  assert.throws(
    () => updatePage(db, pid, l1.id, { parent_id: l3.id }, OWNER),
    (e: unknown) => e instanceof BoardError && e.code === "bad_request" && /внутрь неё самой/.test(e.message),
  );
  assert.throws(() => updatePage(db, pid, l1.id, { parent_id: l1.id }, OWNER), code("bad_request"));

  // Поддерево высоты 2 под страницу пятого уровня — глубина 7.
  const x = page(db, pid, "x");
  const y = page(db, pid, "y", x.id);
  assert.throws(() => updatePage(db, pid, x.id, { parent_id: l5.id }, OWNER), code("bad_request"));
  // Лист под страницу шестого уровня — тоже 7.
  assert.throws(() => updatePage(db, pid, y.id, { parent_id: l6.id }, OWNER), code("bad_request"));
  // Под четвёртый уровень — можно.
  assert.equal(updatePage(db, pid, x.id, { parent_id: l4.id }, OWNER).parent_id, l4.id);
});

test("перенос перенумеровывает позиции соседей 0..n", () => {
  const { db, pid } = setup();
  const a = page(db, pid, "А");
  page(db, pid, "Б");
  const c = page(db, pid, "В");
  const p = page(db, pid, "П");
  page(db, pid, "Ч", p.id);

  updatePage(db, pid, c.id, { position: 0 }, OWNER);
  assert.deepEqual(children(db, pid, null), ["В:0", "А:1", "Б:2", "П:3"]);

  updatePage(db, pid, a.id, { parent_id: p.id }, OWNER);
  assert.deepEqual(children(db, pid, null), ["В:0", "Б:1", "П:2"]);
  assert.deepEqual(children(db, pid, p.id), ["Ч:0", "А:1"]);

  updatePage(db, pid, a.id, { parent_id: null, position: 1 }, OWNER);
  assert.deepEqual(children(db, pid, null), ["В:0", "А:1", "Б:2", "П:3"]);
  assert.deepEqual(children(db, pid, p.id), ["Ч:0"]);
});

test("перенос под страницу чужого проекта — bad_request", () => {
  const { db, pid, pid2 } = setup();
  const a = page(db, pid, "А");
  const other = page(db, pid2, "Чужая");
  assert.throws(() => updatePage(db, pid, a.id, { parent_id: other.id }, OWNER), code("bad_request"));
});

test("revertPage к версии 1 — новая версия с телом версии 1", () => {
  const { db, pid } = setup();
  const a = createPage(db, pid, { title: "А", kind: "requirements", body: "один" }, OWNER);
  updatePage(db, pid, a.id, { title: "Б", body: "два", kind: "decisions" }, LEAD);
  const r = revertPage(db, pid, a.id, 1, OWNER);
  assert.equal(r.version, 3);
  assert.equal(r.body, "один");
  assert.equal(r.title, "А");
  assert.equal(r.kind, "requirements");
  const v3 = getVersion(db, a.id, 3)!;
  assert.equal(v3.note, "возврат к версии 1");
  assert.equal(v3.body, "один");
  assert.equal(v3.author, KB_OWNER);
  assert.throws(() => revertPage(db, pid, a.id, 9, OWNER), code("not_found"));
});

// --- корзина

test("trashPage убирает страницу с потомками из дерева, restorePage возвращает", () => {
  const { db, pid } = setup();
  const a = page(db, pid, "А");
  const b = page(db, pid, "Б", a.id);
  const c = page(db, pid, "В", b.id);
  const other = page(db, pid, "Другая");

  const gone = trashPage(db, pid, a.id, OWNER);
  assert.deepEqual(gone.map((p) => p.id).sort(), [a.id, b.id, c.id].sort());
  assert.equal(new Set(gone.map((p) => p.deleted)).size, 1);
  assert.deepEqual(kbTree(db, pid).pages.map((p) => p.id), [other.id]);
  assert.equal(getPage(db, other.id)!.position, 0);
  assert.deepEqual(listTrash(db, pid).map((p) => p.id).sort(), [a.id, b.id, c.id].sort());
  assert.throws(() => trashPage(db, pid, a.id, OWNER), code("conflict"));

  const back = restorePage(db, pid, a.id, OWNER);
  assert.equal(back.deleted, null);
  assert.deepEqual(kbTree(db, pid).pages.map((p) => p.id).sort(), [a.id, b.id, c.id, other.id].sort());
  assert.equal(getPage(db, c.id)!.parent_id, b.id);
  assert.deepEqual(listTrash(db, pid), []);
  assert.throws(() => restorePage(db, pid, a.id, OWNER), code("conflict"));
});

test("restorePage: потомок, удалённый раньше отдельно, остаётся в корзине", () => {
  const { db, pid } = setup();
  const a = page(db, pid, "А");
  const b = page(db, pid, "Б", a.id);
  trashPage(db, pid, b.id, OWNER);
  updatePageRow(db, b.id, { deleted: "2026-01-01 00:00:00" });
  trashPage(db, pid, a.id, OWNER);
  restorePage(db, pid, a.id, OWNER);
  assert.equal(getPage(db, a.id)!.deleted, null);
  assert.equal(getPage(db, b.id)!.deleted, "2026-01-01 00:00:00");
});

test("restorePage: родитель в корзине — страница возвращается в корень", () => {
  const { db, pid } = setup();
  const r = page(db, pid, "Корень");
  const a = page(db, pid, "А");
  const b = page(db, pid, "Б", a.id);
  const c = page(db, pid, "В", b.id);
  trashPage(db, pid, b.id, OWNER);
  updatePageRow(db, b.id, { deleted: "2026-01-01 00:00:00" });
  updatePageRow(db, c.id, { deleted: "2026-01-01 00:00:00" });
  trashPage(db, pid, a.id, OWNER);

  const back = restorePage(db, pid, b.id, OWNER);
  assert.equal(back.parent_id, null);
  assert.equal(getPage(db, c.id)!.deleted, null);
  assert.equal(getPage(db, c.id)!.parent_id, b.id);
  assert.deepEqual(children(db, pid, null), ["Корень:0", "Б:1"]);
  assert.equal(r.position, 0);
});

// --- поиск

test("searchPages: кириллица без учёта регистра, заголовок выше, сниппет", () => {
  const { db, pid } = setup();
  const inBody = page(db, pid, "Заметки", null, "здесь собраны требования к продукту");
  const inTitle = page(db, pid, "Требования", null, "пункты");
  page(db, pid, "Прочее", null, "ничего");
  const res = searchPages(db, pid, "ТРЕБОВ");
  assert.deepEqual(res.map((r) => r.page_id), [inTitle.id, inBody.id]);
  assert.equal(res[0]!.title, "Требования");
  assert.match(res[1]!.snippet, /требования к продукту/);
  assert.deepEqual(searchPages(db, pid, "   "), []);
});

test("searchPages: сниппет не длиннее ~160 вокруг совпадения, корзина и подсказки не ищутся, не больше 50", () => {
  const { db, pid } = setup();
  const long = `${"а".repeat(500)} иголка ${"б".repeat(500)}`;
  page(db, pid, "Длинная", null, long);
  const [hit] = searchPages(db, pid, "иголка");
  assert.ok(hit!.snippet.length <= 162);
  assert.match(hit!.snippet, /^…а+ иголка б+…$/);

  const dead = page(db, pid, "Мёртвая иголка");
  trashPage(db, pid, dead.id, OWNER);
  assert.equal(searchPages(db, pid, "иголка").length, 1);

  page(db, pid, "Подсказка", null, kbStarterBody("скрытый текст"));
  assert.deepEqual(searchPages(db, pid, "скрытый"), []);

  for (let i = 0; i < 60; i++) page(db, pid, `много ${i}`);
  assert.equal(searchPages(db, pid, "много").length, 50);
});

// --- дерево и стартовый набор

test("kbTree: без тел, open_questions, blank у пустой базы", () => {
  const { db, pid } = setup();
  const empty = kbTree(db, pid);
  assert.deepEqual(empty.pages, []);
  assert.equal(empty.blank, true);
  assert.equal(empty.open_questions, 0);
  page(db, pid, "А", null, "текст");
  insertQuestion(db, { project_id: pid, page_id: null, plan_id: null, text: "?", asked_by: "lead", created: "2026-11-26 10:00:00" });
  const t = kbTree(db, pid);
  assert.equal(t.blank, false);
  assert.equal(t.open_questions, 1);
  assert.equal("body" in t.pages[0]!, false);
});

test("ensureStarterPages: дважды — ровно четыре страницы; blank до и после записи текста", () => {
  const { db, pid } = setup();
  const first = ensureStarterPages(db, pid, OWNER);
  assert.equal(first.length, KB_STARTER_PAGES.length);
  assert.equal(first.length, 4);
  assert.deepEqual(ensureStarterPages(db, pid, OWNER), []);
  const tree = kbTree(db, pid);
  assert.equal(tree.pages.length, 4);
  assert.deepEqual(tree.pages.map((p) => p.kind), ["overview", "requirements", "decisions", "questions"]);
  assert.ok(tree.pages.every((p) => p.parent_id === null));
  assert.equal(tree.blank, true);

  updatePage(db, pid, first[1]!.id, { body: "Должно работать офлайн." }, OWNER);
  assert.equal(kbTree(db, pid).blank, false);
});

test("ensureStarterPages: досоздаёт только недостающие виды", () => {
  const { db, pid } = setup();
  const own = createPage(db, pid, { title: "Мои решения", kind: "decisions" }, OWNER);
  const made = ensureStarterPages(db, pid, OWNER);
  assert.deepEqual(made.map((p) => p.kind), ["overview", "requirements", "questions"]);
  trashPage(db, pid, own.id, OWNER);
  assert.deepEqual(ensureStarterPages(db, pid, OWNER).map((p) => p.kind), ["decisions"]);
});
