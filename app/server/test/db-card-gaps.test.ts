import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, cardBodyGaps, cardIncomplete } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { fillCardGaps, getTask, listAllTasks, listPlanTasks, listTasks, updateTask } from "../src/db/tasks.ts";

// Списки задач без тел (журнал помех № 15): отметка «карточка не заполнена» по телу хранится в card_gaps.

const FULL = "## Цель\nСделать хорошо.\n\n## Что сделать\n- [ ] шаг\n";
const TEMPLATE = "## Цель\n<!-- шаблон -->\n\n## Что сделать\n- [ ]\n";
const NO_TODO = "## Цель\nЕсть.\n\n## Что сделать\n\n## Журнал\n";

function setup(t: { after: (fn: () => void) => void }, file = ":memory:") {
  const db = openDb(file);
  t.after(() => db.close());
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-06 10:00" });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true" }), "2026-12-06 10:00").id;
  return { db, board, pid };
}

const gapsOf = (db: ReturnType<typeof openDb>, pid: number, id: string) =>
  (db.prepare("SELECT card_gaps FROM tasks WHERE project_id = ? AND id = ?").get(pid, id) as { card_gaps: string | null }).card_gaps;

test("card_gaps: пишется при создании и смене тела; отметка списка совпадает с cardIncomplete по телу", (t) => {
  const { db, board, pid } = setup(t);
  const cases: [string, string[], string][] = [
    ["SPR-1-A-FULL", ["a/"], FULL],
    ["SPR-1-A-TPL", ["a/"], TEMPLATE],
    ["SPR-1-A-TODO", ["a/"], NO_TODO],
    ["SPR-1-A-FREE", [], FULL],
    ["SPR-1-A-BOTH", ["-"], TEMPLATE],
    ["SPR-1-A-NONE", ["a/"], ""],
  ];
  for (const [id, scope, body] of cases) board.create(pid, { id, title: id, priority: "P2", scope, body });
  const bodyOf = (id: string) => (db.prepare("SELECT body FROM tasks WHERE project_id = ? AND id = ?").get(pid, id) as { body: string }).body;
  // пустое тело board.create заменяет шаблоном — сверка с тем, что записано
  for (const [id] of cases) assert.equal(gapsOf(db, pid, id), cardBodyGaps(bodyOf(id)), id);
  assert.notEqual(gapsOf(db, pid, "SPR-1-A-TPL"), "");
  const check = () => {
    const list = new Map(listTasks(db, pid).map((x) => [x.id, x]));
    for (const [id] of cases) {
      const one = getTask(db, pid, id)!;
      assert.equal(list.get(id)!.incomplete, cardIncomplete(one.scope, bodyOf(id)), `список ${id}`);
      assert.equal(one.incomplete, list.get(id)!.incomplete, `карточка ${id}`);
    }
  };
  check();
  assert.notEqual(listTasks(db, pid).find((x) => x.id === "SPR-1-A-TPL")!.incomplete, null);
  // тело дописали — отметка снята; испортили — вернулась
  updateTask(db, pid, "SPR-1-A-TPL", { body: FULL });
  assert.equal(gapsOf(db, pid, "SPR-1-A-TPL"), "");
  updateTask(db, pid, "SPR-1-A-FULL", { body: TEMPLATE });
  assert.equal(gapsOf(db, pid, "SPR-1-A-FULL"), cardBodyGaps(TEMPLATE));
  check();
  assert.equal(listTasks(db, pid).find((x) => x.id === "SPR-1-A-TPL")!.incomplete, null);
  assert.match(listAllTasks(db).find((x) => x.id === "SPR-1-A-FULL")!.incomplete ?? "", /«Цель»/);
});

test("card_gaps: тело правят мимо db/tasks.ts — триггер сбрасывает отметку, список берёт тело сам, fillCardGaps досчитывает", (t) => {
  const { db, board, pid } = setup(t);
  board.create(pid, { id: "SPR-1-A-X", title: "x", priority: "P2", scope: ["a/"], body: FULL });
  board.create(pid, { id: "SPR-1-A-Y", title: "y", priority: "P2", scope: ["a/"], body: FULL });
  // другой столбец или то же тело — отметка остаётся
  db.prepare("UPDATE tasks SET title = 'xx', body = body WHERE project_id = ? AND id = ?").run(pid, "SPR-1-A-X");
  assert.equal(gapsOf(db, pid, "SPR-1-A-X"), "");
  db.prepare("UPDATE tasks SET body = ? WHERE project_id = ? AND id = ?").run(TEMPLATE, pid, "SPR-1-A-X");
  assert.equal(gapsOf(db, pid, "SPR-1-A-X"), null, "триггер сбросил");
  assert.equal(gapsOf(db, pid, "SPR-1-A-Y"), "", "соседняя задача не тронута");
  assert.match(listTasks(db, pid).find((x) => x.id === "SPR-1-A-X")!.incomplete ?? "", /«Цель»/, "сброшенная — по телу");
  assert.equal(listTasks(db, pid).find((x) => x.id === "SPR-1-A-Y")!.incomplete, null);
  assert.equal(fillCardGaps(db), 1);
  assert.equal(gapsOf(db, pid, "SPR-1-A-X"), cardBodyGaps(TEMPLATE));
  assert.equal(fillCardGaps(db), 0, "второй раз — нечего");
});

test("card_gaps: openDb досчитывает отметку задачам без неё (база до миграции)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-gaps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "board.db");
  {
    const db = openDb(file);
    const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-06 10:00" });
    const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true" }), "2026-12-06 10:00").id;
    board.create(pid, { id: "SPR-1-A-OLD", title: "old", priority: "P2", scope: ["a/"], body: TEMPLATE });
    db.exec("UPDATE tasks SET card_gaps = NULL");
    db.close();
  }
  const db = openDb(file);
  t.after(() => db.close());
  const row = db.prepare("SELECT card_gaps FROM tasks WHERE id = 'SPR-1-A-OLD'").get() as { card_gaps: string | null };
  assert.equal(row.card_gaps, cardBodyGaps(TEMPLATE));
});

test("списки задач не читают тела и находки линз; новый столбец задачи в списке есть", (t) => {
  const { db, board, pid } = setup(t);
  board.create(pid, { id: "SPR-1-A-X", title: "x", priority: "P2", scope: ["a/"], body: FULL });
  db.exec("UPDATE tasks SET plan_id = NULL");
  const sqls: string[] = [];
  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => {
    sqls.push(sql);
    return prepare(sql);
  });
  listTasks(db, pid);
  listAllTasks(db);
  listPlanTasks(db, pid, 1);
  const lists = sqls.filter((s) => /FROM tasks/.test(s) && /SELECT/.test(s) && /ORDER BY|WHERE/.test(s) && !/COUNT|SUM|pragma/i.test(s));
  assert.ok(lists.length >= 3, `списков ${lists.length}`);
  for (const s of lists) {
    const head = s.slice(0, s.indexOf("FROM tasks"));
    assert.doesNotMatch(head, /\*|"body"|"lens_findings"/, s);
    assert.match(head, /"card_gaps"/, s);
    assert.match(head, /"title"/, s);
  }
});

test("столбцы задачи запоминаются на базу, migrate их сбрасывает: база, мигрированная на ходу, пишет card_gaps", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS, []);
  assert.deepEqual(listTasks(db, 1), [], "столбцы прочитаны до файловых миграций — card_gaps ещё нет");
  migrate(db);
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-06 10:00" });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true" }), "2026-12-06 10:00").id;
  board.create(pid, { id: "SPR-1-A-X", title: "x", priority: "P2", scope: ["a/"], body: TEMPLATE });
  assert.equal(gapsOf(db, pid, "SPR-1-A-X"), cardBodyGaps(TEMPLATE));
  assert.ok("card_gaps" in (db.prepare("SELECT * FROM tasks").get() as object));
});
