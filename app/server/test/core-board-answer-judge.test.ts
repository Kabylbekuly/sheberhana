import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { TaskEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard, isOwnerAnswer } from "../src/core/board.ts";
import { registerLive } from "../src/core/live-registry.ts";
import { BoardError } from "../src/core/errors.ts";

// answerByJudge: ответ судьи за владельца — заметка «решил <label> за владельца: … — <причина>» от by.who,
// снятие с паузы; событие не считается ответом владельца, вопрос о разрешении команды судья не решает.

const ID = "SPR-1-A-JUDGE";
const BY = { who: "judge", label: "claude/opus", reason: "вариант дешевле и обратим" };

function setup(commands: string[] = ["npm test"]) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-judge", check: "true", commands }), "2026-12-07 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: "Выбрать базу", scope: ["src/"] }));
  board.take(pid, ID, "w1");
  const question = () =>
    db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, ID) as
      | { question: string; options: string; details: string }
      | undefined;
  return { db, pid, board, bus, question, events: () => listEvents(db, pid, ID), commands: () => getProject(db, pid)!.commands };
}

test("answerByJudge с option: задача new, вопрос снят, заметка «решил … за владельца» от by.who", () => {
  const s = setup();
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  const t = s.board.answerByJudge(s.pid, ID, { option: 2 }, BY);
  assert.equal(t.status, "new");
  assert.equal(t.hold_reason, undefined);
  assert.equal(s.question(), undefined, "вопрос снят вместе с паузой");
  const note = s.events().find((e) => e.text.startsWith("решил "))!;
  assert.equal(note.who, "judge");
  assert.equal(note.kind, "note");
  assert.equal(note.text, "решил claude/opus за владельца: postgres — вариант дешевле и обратим");
  assert.ok(!s.events().some((e) => e.text.startsWith("владелец:")), "заметки владельца нет");
  assert.equal(s.events().at(-1)!.kind, "resume");
});

test("answerByJudge текстом: тот же путь ответа, вариант и пояснение склеиваются", () => {
  const s = setup();
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  s.board.answerByJudge(s.pid, ID, { option: 1, text: "файл рядом с базой" }, BY);
  assert.ok(s.events().some((e) => e.text === "решил claude/opus за владельца: sqlite — файл рядом с базой — вариант дешевле и обратим"));
  s.board.take(s.pid, ID, "w1");
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  const t = s.board.answerByJudge(s.pid, ID, { text: "берём mongo" }, BY);
  assert.equal(t.status, "new");
  assert.ok(s.events().some((e) => e.text === "решил claude/opus за владельца: берём mongo — вариант дешевле и обратим"));
});

test("событие ответа судьи не проходит isOwnerAnswer, ответ владельца — проходит", (t) => {
  const s = setup();
  const notes: TaskEvent[] = [];
  const off = s.bus.on((e) => {
    if (e.type === "task.event" && e.event.kind === "note") notes.push(e.event);
  });
  t.after(off);
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  s.board.answerByJudge(s.pid, ID, { option: 1 }, BY);
  const judgeNote = notes.find((e) => e.text.startsWith("решил "))!;
  assert.equal(isOwnerAnswer(judgeNote), false);
  s.board.take(s.pid, ID, "w1");
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  s.board.answer(s.pid, ID, { option: 1 });
  const ownerNote = notes.find((e) => e.text.startsWith("владелец:"))!;
  assert.equal(isOwnerAnswer(ownerNote), true);
});

test("answerByJudge распознаёт вариант из текста через общий разбор ответа", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  const task = s.board.answerByJudge(s.pid, ID, { text: "  второй вариант  " }, BY);
  assert.equal(task.status, "new");
  assert.equal(s.question(), undefined);
  assert.ok(s.events().some((e) => e.text ===
    "решил claude/opus за владельца: postgres (понято из «второй вариант») — вариант дешевле и обратим"));
});

test("вопрос о разрешении команды: отказ forbidden, задача hold, команды и журнал прежние", () => {
  const s = setup();
  s.board.askPermission(s.pid, ID, ["flutter build"]);
  const before = s.events().length;
  for (const input of [{ option: 1 }, { option: 2 }, { text: "да" }]) {
    assert.throws(
      () => s.board.answerByJudge(s.pid, ID, input, BY),
      (err: unknown) => err instanceof BoardError && err.code === "forbidden",
      JSON.stringify(input),
    );
  }
  const t = getTask(s.db, s.pid, ID)!;
  assert.equal(t.status, "hold");
  assert.ok(s.question(), "вопрос остался");
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.equal(s.events().length, before, "журнал не изменился");
  // владелец тем же вопросом отвечает как раньше
  s.board.answer(s.pid, ID, { option: 1 });
  assert.deepEqual(s.commands(), ["npm test", "flutter build"]);
});

test("answerByJudge в живую сессию: задача work за её агентом, ответ уходит после COMMIT", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  const delivered: { reply: string; status: string }[] = [];
  const off = registerLive(s.db, s.pid, ID, {
    agent: "w1",
    view: () => ({ live: true, state: "waiting" }),
    waitingAnswer: () => true,
    deliverAnswer: (reply) => delivered.push({ reply, status: getTask(s.db, s.pid, ID)!.status }),
    send: () => "live",
    stop: () => {},
    cont: () => true,
  });
  t.after(off);
  const task = s.board.answerByJudge(s.pid, ID, { option: 2 }, BY);
  assert.equal(task.status, "work");
  assert.equal(task.owner, "w1");
  assert.equal(s.question(), undefined, "вопрос снят");
  assert.deepEqual(delivered, [{ reply: "postgres", status: "work" }], "ответ отправлен один раз, когда задача уже в work");
  assert.ok(s.events().some((e) => e.text === "решил claude/opus за владельца: postgres — вариант дешевле и обратим"));
  assert.ok(s.events().some((e) => e.text.includes("ответ передан в живую сессию w1")));
});

test("answerByJudge без ждущей сессии: обычное снятие паузы в new, ответ не отправляется", (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  const delivered: string[] = [];
  const off = registerLive(s.db, s.pid, ID, {
    agent: "w1",
    view: () => ({ live: true, state: "running" }),
    waitingAnswer: () => false,
    deliverAnswer: (reply) => delivered.push(reply),
    send: () => "live",
    stop: () => {},
    cont: () => true,
  });
  t.after(off);
  const task = s.board.answerByJudge(s.pid, ID, { option: 1 }, BY);
  assert.equal(task.status, "new");
  assert.deepEqual(delivered, []);
});

test("общая проверка ответа: не hold — conflict, чужой вариант — bad_request, пустой ответ — bad_request", () => {
  const s = setup();
  assert.throws(
    () => s.board.answerByJudge(s.pid, ID, { option: 1 }, BY),
    (err: unknown) => err instanceof BoardError && err.code === "conflict",
  );
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  assert.throws(
    () => s.board.answerByJudge(s.pid, ID, { option: 3 }, BY),
    (err: unknown) => err instanceof BoardError && err.code === "bad_request",
  );
  assert.throws(
    () => s.board.answerByJudge(s.pid, ID, { text: "  " }, BY),
    (err: unknown) => err instanceof BoardError && err.code === "bad_request",
  );
  assert.equal(getTask(s.db, s.pid, ID)!.status, "hold");
});
