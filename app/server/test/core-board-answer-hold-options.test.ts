import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createBoard } from "../src/core/board.ts";
import { createBoardCore } from "../src/core/board-core.ts";
import { EventBus } from "../src/core/bus.ts";

test("ответ на вычисленные варианты паузы без task_questions", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const deps = { db, bus: new EventBus() };
  const board = createBoard(deps);
  const core = createBoardCore(deps);
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "test", path: "/tmp/hold-options" }), "2026-12-07 10:00").id;
  const id = "SPR-1-A-HOLD";
  board.create(pid, CreateTaskSchema.parse({ id, title: "Пауза", scope: ["a"] }));
  assert.equal(core.getQuestion(pid, id), null);
  assert.equal(core.getQuestion(pid, "missing"), null);
  for (const source of ["owner", "auto"] as const) {
    for (const input of [{ option: 1 }, { text: "да" }, { text: "1" }, { text: "Продолжай" }]) {
      board.hold(pid, id, "Ждём релиза", source);
      assert.deepEqual(core.getQuestion(pid, id), { question: "Ждём релиза", options: ["Продолжай", "Реши сам, как лучше"] });
      assert.equal(db.prepare("SELECT count(*) AS n FROM task_questions").get()!.n, 0);
      assert.throws(() => board.answer(pid, id, { option: 3 }), { code: "bad_request" });
      assert.equal(board.answer(pid, id, input).status, "new");
      const event = db.prepare("SELECT text FROM task_events WHERE who = 'owner' AND kind = 'note' ORDER BY rowid DESC LIMIT 1").get()!;
      assert.match(String(event.text), /^владелец: Продолжай/);
      if ("text" in input) assert.match(String(event.text), /понято из/);
    }
  }
  board.hold(pid, id, "A или B?", "agent");
  assert.deepEqual(core.getQuestion(pid, id), { question: "A или B?", options: ["A", "B"] });
  board.hold(pid, id, "dev завершился, не закрыв задачу", "auto");
  assert.equal(core.getQuestion(pid, id), null);
  assert.throws(() => board.answer(pid, id, { option: 1 }), { code: "bad_request" });
  board.ask(pid, id, { question: "Выбор?", options: ["Особый", "Другой"] });
  assert.deepEqual(core.getQuestion(pid, id), { question: "Выбор?", options: ["Особый", "Другой"] });
});

test("стык с listAttention: при пустом hold_reason варианты берутся из последнего события HOLD в журнале", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const deps = { db, bus: new EventBus() };
  const board = createBoard(deps);
  const core = createBoardCore(deps);
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "test", path: "/tmp/hold-fallback" }), "2026-12-07 10:00").id;
  const id = "SPR-1-A-EV";
  board.create(pid, CreateTaskSchema.parse({ id, title: "Пауза из журнала", scope: ["a"] }));
  board.hold(pid, id, "Первый вариант или второй вариант?", "agent");
  db.prepare("UPDATE tasks SET hold_reason = NULL WHERE project_id = ? AND id = ?").run(pid, id);
  assert.deepEqual(core.getQuestion(pid, id), {
    question: "Первый вариант или второй вариант?",
    options: ["Первый вариант", "второй вариант"],
  });
  assert.equal(board.answer(pid, id, { option: 2 }).status, "new");
  const event = db.prepare("SELECT text FROM task_events WHERE who = 'owner' AND kind = 'note' ORDER BY rowid DESC LIMIT 1").get()!;
  assert.equal(String(event.text), "владелец: второй вариант");

  board.hold(pid, id, "dev завершился, не закрыв задачу", "auto");
  db.prepare("UPDATE tasks SET hold_reason = '' WHERE project_id = ? AND id = ?").run(pid, id);
  assert.equal(core.getQuestion(pid, id), null);
  assert.throws(() => board.answer(pid, id, { option: 1 }), { code: "bad_request" });
});
