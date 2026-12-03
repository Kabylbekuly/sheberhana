import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { parseAnswerIntent } from "../src/core/answer-intent.ts";

const OPTS = ["Сделать A", "Сделать B", "Третий путь"];

test("число и «вариант N» выбирают вариант, вне диапазона — null", () => {
  assert.equal(parseAnswerIntent("1", OPTS), 1);
  assert.equal(parseAnswerIntent(" 2. ", OPTS), 2);
  assert.equal(parseAnswerIntent("вариант 3", OPTS), 3);
  assert.equal(parseAnswerIntent("№2", OPTS), 2);
  assert.equal(parseAnswerIntent("4", OPTS), null);
  assert.equal(parseAnswerIntent("0", OPTS), null);
});

test("порядковые слова", () => {
  assert.equal(parseAnswerIntent("второй", OPTS), 2);
  assert.equal(parseAnswerIntent("Третий вариант", OPTS), 3);
  assert.equal(parseAnswerIntent("четвёртый", OPTS), null);
});

test("текст варианта без регистра, пробелов и знаков", () => {
  assert.equal(parseAnswerIntent("сделать b!", OPTS), 2);
  assert.equal(parseAnswerIntent("  ТРЕТИЙ   путь ", OPTS), 3);
});

test("согласие: первый вариант; текст варианта «да» важнее", () => {
  for (const w of ["да", "Да!", "ок", "ага", "делай", "давай", "согласен", "поехали", "yes", "go", "+", "👍"]) {
    assert.equal(parseAnswerIntent(w, OPTS), 1, w);
    assert.equal(parseAnswerIntent(w, ["Один"]), 1, w);
  }
  assert.equal(parseAnswerIntent("да", ["Нет", "Да"]), 2);
});

test("прочее и вопрос без вариантов — null", () => {
  assert.equal(parseAnswerIntent("да, но сначала посмотри тесты и поправь их", OPTS), null);
  assert.equal(parseAnswerIntent("нет", OPTS), null);
  assert.equal(parseAnswerIntent("", OPTS), null);
  assert.equal(parseAnswerIntent("да", []), null);
  assert.equal(parseAnswerIntent("1", []), null);
});

const T0 = "2026-12-04 10:00";
const ID = "SPR-1-A-ONE";

function setup(options: string[]) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  board.create(p.id, CreateTaskSchema.parse({ id: ID, title: "Задача", scope: ["src/a.ts"] }));
  board.take(p.id, ID, "dev-1");
  board.ask(p.id, ID, { question: "Как?", options });
  return { db, pid: p.id, board };
}

const lastOwner = (s: ReturnType<typeof setup>) => listEvents(s.db, s.pid, ID).filter((e) => e.who === "owner").at(-1)?.text;

test("board.answer: «да» выбирает первый вариант с пометкой и снимает паузу", () => {
  const s = setup(["Сделать A", "Сделать B"]);
  s.board.answer(s.pid, ID, { text: "да" });
  assert.equal(lastOwner(s), "владелец: Сделать A (понято из «да»)");
  assert.notEqual(getTask(s.db, s.pid, ID)?.status, "hold");
});

test("board.answer: номер и текст варианта", () => {
  const s = setup(["Сделать A", "Сделать B"]);
  s.board.answer(s.pid, ID, { text: "2" });
  assert.equal(lastOwner(s), "владелец: Сделать B (понято из «2»)");
  const s2 = setup(["Сделать A", "Сделать B"]);
  s2.board.answer(s2.pid, ID, { text: "сделать a" });
  assert.equal(lastOwner(s2), "владелец: Сделать A (понято из «сделать a»)");
});

test("board.answer: прочий и длинный текст остаётся заметкой", () => {
  const s = setup(["Сделать A", "Сделать B"]);
  s.board.answer(s.pid, ID, { text: "да, но сначала поправь тесты" });
  assert.equal(lastOwner(s), "владелец: да, но сначала поправь тесты");
});

test("board.answer: вопрос без вариантов — как раньше; кнопка не меняется", () => {
  const s = setup([]);
  s.board.answer(s.pid, ID, { text: "да" });
  assert.equal(lastOwner(s), "владелец: да");
  const s2 = setup(["Сделать A", "Сделать B"]);
  s2.board.answer(s2.pid, ID, { option: 2, text: "да" });
  assert.equal(lastOwner(s2), "владелец: Сделать B — да");
});

test("board.answer: число вне диапазона — заметка", () => {
  const s = setup(["Сделать A", "Сделать B"]);
  s.board.answer(s.pid, ID, { text: "7" });
  assert.equal(lastOwner(s), "владелец: 7");
});
