import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { TaskEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { getTask, listEvents, listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard, isOwnerAnswer } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { depsMessage, depsState } from "../src/core/rules.ts";

// Выходы автопилота (board-auto.ts): answerPermissionByJudge — ответ судьи на вопрос о разрешении команды,
// closeByRule — закрытие задачи с паузы по правилу (hold → done, merged "-" — зависимые не ждут слияния).

const ID = "SPR-1-A-AUTO";
const DEP = "SPR-1-B-DEP";
const BY = { who: "judge", label: "claude/opus", reason: "команда нужна только для тестов" };

function setup(commands: string[] = ["npm ci"]) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-auto", check: "true", commands }), "2026-12-09 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: "Прогнать тесты", scope: ["src/"] }));
  const question = () =>
    db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, ID) as
      | { question: string; options: string; details: string }
      | undefined;
  return {
    db,
    pid,
    board,
    bus,
    question,
    events: (id = ID) => listEvents(db, pid, id),
    commands: () => getProject(db, pid)!.commands,
    dep: () => depsState(getTask(db, pid, DEP)!, listTasks(db, pid)),
  };
}

/** Задача в hold с вопросом о разрешении команды. */
function holdWithPermission(s: ReturnType<typeof setup>, prefixes: string[]): void {
  s.board.take(s.pid, ID, "w1");
  s.board.askPermission(s.pid, ID, prefixes);
}

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof BoardError, `ждём BoardError, а не ${String(err)}`);
    return err.code;
  }
  return "";
};

test("allow: команда в project.commands, задача new, заметка «разрешил claude/opus за владельца», повтор не дублирует", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  holdWithPermission(s, ["npm test"]);
  const notes: TaskEvent[] = [];
  const off = s.bus.on((e) => {
    if (e.type === "task.event" && e.event.kind === "note") notes.push(e.event);
  });
  t.after(off);
  const task = s.board.answerPermissionByJudge(s.pid, ID, { allow: true, hint: "" }, BY);
  assert.equal(task.status, "new");
  assert.equal(s.question(), undefined, "вопрос снят вместе с паузой");
  assert.deepEqual(s.commands(), ["npm ci", "npm test"]);
  const note = notes.find((e) => e.text.startsWith("разрешил "))!;
  assert.equal(note.who, "judge");
  assert.equal(note.text, "разрешил claude/opus за владельца: `npm test` — команда нужна только для тестов");
  assert.equal(isOwnerAnswer(note), false, "событие не считается ответом владельца");
  assert.equal(s.events().at(-1)!.kind, "resume");
  // повтор с той же командой не дублирует запись в проекте
  holdWithPermission(s, ["npm test"]);
  s.board.answerPermissionByJudge(s.pid, ID, { allow: true, hint: "" }, BY);
  assert.deepEqual(s.commands(), ["npm ci", "npm test"]);
});

test("deny: команды не изменились, задача new, в журнале подсказка «обойдись без неё — …»", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  holdWithPermission(s, ["npm test"]);
  const notes: TaskEvent[] = [];
  const off = s.bus.on((e) => {
    if (e.type === "task.event" && e.event.kind === "note") notes.push(e.event);
  });
  t.after(off);
  const task = s.board.answerPermissionByJudge(s.pid, ID, { allow: false, hint: "запусти node --test напрямую" }, BY);
  assert.equal(task.status, "new");
  assert.equal(s.question(), undefined, "вопрос снят вместе с паузой");
  assert.deepEqual(s.commands(), ["npm ci"]);
  const note = notes.find((e) => e.text.includes("не разрешил"))!;
  assert.equal(note.who, "judge");
  assert.equal(note.text, "claude/opus не разрешил `npm test`: обойдись без неё — запусти node --test напрямую");
  assert.equal(isOwnerAnswer(note), false, "событие отказа тоже не считается ответом владельца");
  assert.equal(s.events().at(-1)!.kind, "resume");
});

test("deny без подсказки: bad_request, задача остаётся hold с вопросом", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  holdWithPermission(s, ["npm test"]);
  assert.equal(codeOf(() => s.board.answerPermissionByJudge(s.pid, ID, { allow: false, hint: "  " }, BY)), "bad_request");
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  assert.ok(s.question(), "вопрос остался");
});

test("обычный вопрос, пауза без вопроса или нет паузы: conflict / not_found, задача не меняется", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  // несуществующая задача — not_found
  assert.equal(codeOf(() => s.board.answerPermissionByJudge(s.pid, "SPR-1-A-NOPE", { allow: true, hint: "" }, BY)), "not_found");
  // задача в new — отвечать не на что
  assert.equal(codeOf(() => s.board.answerPermissionByJudge(s.pid, ID, { allow: true, hint: "" }, BY)), "conflict");
  // обычная пауза без вопроса (в task_questions нет строки)
  s.board.take(s.pid, ID, "w1");
  s.board.hold(s.pid, ID, "жду проверки руками");
  assert.equal(codeOf(() => s.board.answerPermissionByJudge(s.pid, ID, { allow: true, hint: "" }, BY)), "conflict");
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  // обычный вопрос агента (без details разрешения)
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  const before = s.events().length;
  for (const input of [{ allow: true, hint: "" }, { allow: false, hint: "не надо" }]) {
    assert.equal(codeOf(() => s.board.answerPermissionByJudge(s.pid, ID, input, BY)), "conflict", JSON.stringify(input));
  }
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  assert.ok(s.question(), "вопрос остался");
  assert.deepEqual(s.commands(), ["npm ci"]);
  assert.equal(s.events().length, before, "журнал не изменился");
  // владелец отвечает на обычный вопрос как раньше
  s.board.answer(s.pid, ID, { option: 1 });
  assert.equal(getTask(s.db, s.pid, ID)!.status, "new");
});

test("closeByRule: задача done, событие done «закрыто по правилу: …», вопрос снят", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.board.take(s.pid, ID, "w1");
  s.board.ask(s.pid, ID, { question: "Что делать дальше?", options: ["продолжить", "закрыть"] });
  s.db.prepare("UPDATE tasks SET lenses_pending = 1 WHERE project_id = ? AND id = ?").run(s.pid, ID);
  const types: string[] = [];
  const off = s.bus.on((e) => types.push(e.type));
  t.after(off);
  const task = s.board.closeByRule(s.pid, ID, { note: "три паузы подряд без прогресса" });
  assert.equal(task.status, "done");
  assert.ok(!task.owner, "исполнитель снят");
  assert.equal(task.hold_reason, undefined);
  assert.ok(!task.lenses_pending, "флаг линз снят");
  assert.equal(s.question(), undefined);
  const ev = s.events().at(-1)!;
  assert.equal(ev.who, "sheber");
  assert.equal(ev.kind, "done");
  assert.equal(ev.text, "закрыто по правилу: три паузы подряд без прогресса");
  assert.deepEqual(types, ["task.event", "task.changed"]);
});

test("closeByRule не в hold, без note, несуществующая задача или с незакрытой подзадачей: отказ", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  assert.equal(codeOf(() => s.board.closeByRule(s.pid, "SPR-1-A-NOPE", { note: "правило" })), "not_found");
  assert.equal(codeOf(() => s.board.closeByRule(s.pid, ID, { note: "правило" })), "conflict", "в new закрыть нельзя");
  s.board.take(s.pid, ID, "w1");
  assert.equal(codeOf(() => s.board.closeByRule(s.pid, ID, { note: "правило" })), "conflict", "в work закрыть нельзя");
  s.board.hold(s.pid, ID, "вопрос исполнителю");
  assert.equal(codeOf(() => s.board.closeByRule(s.pid, ID, { note: "  " })), "bad_request");
  // родитель с незакрытой подзадачей — закрыть по правилу нельзя, пока подзадача открыта
  s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-A-SUB", title: "Подзадача", scope: ["sub/"], parent_id: ID }));
  assert.equal(codeOf(() => s.board.closeByRule(s.pid, ID, { note: "правило" })), "conflict");
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
  // после архивации подзадачи закрытие по правилу проходит
  s.board.archive(s.pid, "SPR-1-A-SUB", "не нужна", "owner");
  const closed = s.board.closeByRule(s.pid, ID, { note: "подзадачи закрыты", merged: "-" });
  assert.equal(closed.status, "done");
  assert.equal(closed.merged, "-");
});

test('closeByRule с merged "-": зависимая задача становится доступной (depsState пуста)', (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.board.create(s.pid, CreateTaskSchema.parse({ id: DEP, title: "Продолжение", scope: ["web/"], depends_on: [ID] }));
  s.board.take(s.pid, ID, "w1");
  s.board.hold(s.pid, ID, "жду решения");
  assert.deepEqual(s.dep().waiting, [ID], "до закрытия зависимая ждёт");
  const task = s.board.closeByRule(s.pid, ID, { note: "решение владельца не нужно", merged: "-" });
  assert.equal(task.merged, "-");
  const state = s.dep();
  assert.deepEqual(state.waiting, []);
  assert.deepEqual(state.unmerged, []);
  assert.equal(depsMessage(getTask(s.db, s.pid, DEP)!, state), null);
});

test("closeByRule без merged: задача done, зависимая продолжает ждать слияния", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.board.create(s.pid, CreateTaskSchema.parse({ id: DEP, title: "Продолжение", scope: ["web/"], depends_on: [ID] }));
  s.board.take(s.pid, ID, "w1");
  s.board.hold(s.pid, ID, "жду решения");
  const task = s.board.closeByRule(s.pid, ID, { note: "работа уже влита" });
  assert.notEqual(task.merged, "-", "без merged задача ждёт обычного слияния");
  assert.deepEqual(s.dep().waiting, [ID]);
  assert.deepEqual(s.dep().unmerged, [ID]);
});
