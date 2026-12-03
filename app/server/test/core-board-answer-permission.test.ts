import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { applyPermissionAnswer, parsePermissionDetails, permissionQuestion } from "../src/core/permission-request.ts";

// Вопрос «Разрешить `<команда>` в проекте?»: пауза с вариантами и details; ответ кнопкой или «да» меняет команды проекта.

const ID = "SPR-1-A-PERM";

function setup(commands: string[] = ["npm test"]) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-perm", check: "true", commands }), "2026-12-04 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: "Собрать apk", scope: ["src/"] }));
  board.take(pid, ID, "w1");
  const question = () =>
    db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, ID) as
      | { question: string; options: string; details: string }
      | undefined;
  const texts = () => listEvents(db, pid, ID).map((e) => `${e.who}: ${e.text}`);
  return { db, pid, board, question, texts, commands: () => getProject(db, pid)!.commands };
}

test("askPermission: пауза-вопрос агента с двумя вариантами и details JSON", () => {
  const s = setup();
  s.board.askPermission(s.pid, ID, ["flutter build", "make"]);
  const t = getTask(s.db, s.pid, ID)!;
  assert.equal(t.status, "hold");
  assert.equal(
    t.hold_reason,
    "Исполнителю нужна команда `flutter build`. Разрешить в проекте правило `Bash(flutter build:*)`? Ещё отказано: `make`. — варианты: 1) Разрешить `flutter build` в проекте; 2) Не разрешать",
  );
  const q = s.question()!;
  assert.deepEqual(JSON.parse(q.options), ["Разрешить `flutter build` в проекте", "Не разрешать"]);
  assert.deepEqual(JSON.parse(q.details), { kind: "permission", command: "flutter build", allow: 1, deny: 2 });
  // в журнале — пауза агента (вид hold), чтобы «Ждёт меня» показал вопрос с кнопками
  assert.equal(listEvents(s.db, s.pid, ID).at(-1)!.kind, "hold");
});

test("«Разрешить» кнопкой: префикс в команды проекта, заметка, пауза снята", () => {
  const s = setup();
  s.board.askPermission(s.pid, ID, ["flutter build"]);
  const t = s.board.answer(s.pid, ID, { option: 1 });
  assert.equal(t.status, "new");
  assert.deepEqual(s.commands(), ["npm test", "flutter build"]);
  const texts = s.texts();
  assert.ok(texts.includes("owner: владелец: Разрешить `flutter build` в проекте"));
  assert.ok(texts.includes("sheber: владелец разрешил `flutter build` в проекте"));
  assert.equal(s.question(), undefined, "вопрос снят вместе с паузой");
});

test("«да» текстом выбирает «Разрешить»; повторное разрешение не дублирует команду", () => {
  const s = setup();
  s.board.askPermission(s.pid, ID, ["flutter build"]);
  s.board.answer(s.pid, ID, { text: "да" });
  assert.deepEqual(s.commands(), ["npm test", "flutter build"]);
  s.board.take(s.pid, ID, "w1");
  s.board.askPermission(s.pid, ID, ["flutter build"]);
  s.board.answer(s.pid, ID, { option: 1 });
  assert.deepEqual(s.commands(), ["npm test", "flutter build"]);
  assert.equal(s.texts().filter((x) => x === "sheber: владелец разрешил `flutter build` в проекте").length, 2);
});

test("шелл разрешается целой командой", () => {
  const s = setup([]);
  s.board.askPermission(s.pid, ID, ["bash scripts/build.sh"]);
  s.board.answer(s.pid, ID, { option: 1 });
  assert.deepEqual(s.commands(), ["bash scripts/build.sh"]);
});

test("«Не разрешать»: команды проекта прежние, заметка-запрет, пауза снята", () => {
  const s = setup();
  s.board.askPermission(s.pid, ID, ["flutter build"]);
  const t = s.board.answer(s.pid, ID, { option: 2, text: "без сборки" });
  assert.equal(t.status, "new");
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.ok(s.texts().includes("sheber: команда `flutter build` запрещена — обойдись без неё или sheber hold"));
  assert.ok(!s.texts().some((x) => x.includes("владелец разрешил")));
});

test("ответ свободным текстом на вопрос о разрешении — команды не меняются, заметок разрешения нет", () => {
  const s = setup();
  s.board.askPermission(s.pid, ID, ["flutter build"]);
  s.board.answer(s.pid, ID, { text: "соберу сам, пропусти сборку" });
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.ok(!s.texts().some((x) => x.startsWith("sheber: владелец разрешил") || x.startsWith("sheber: команда")));
});

test("applyPermissionAnswer: вариант не «Разрешить» и не «Не разрешать» — null, команды прежние", () => {
  const s = setup();
  const d = parsePermissionDetails(permissionQuestion(["flutter build"]).details)!;
  for (const option of [0, 3, 99]) assert.equal(applyPermissionAnswer(s.db, s.pid, d, option), null, String(option));
  assert.deepEqual(s.commands(), ["npm test"]);
  // проект не найден — «Разрешить» не молчит: заметка с причиной, без исключения
  assert.equal(applyPermissionAnswer(s.db, 9999, d, d.allow), "владелец разрешил `flutter build`, но проект не найден — команда не добавлена");
  assert.deepEqual(s.commands(), ["npm test"]);
});

test("обычный вопрос агента: вариант 1 команды проекта не трогает, details пустой", () => {
  const s = setup();
  s.board.ask(s.pid, ID, { question: "Какую базу брать?", options: ["sqlite", "postgres"] });
  assert.equal(s.question()!.details, "");
  s.board.answer(s.pid, ID, { option: 1 });
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.ok(!s.texts().some((x) => x.startsWith("sheber: владелец разрешил") || x.startsWith("sheber: команда")));
});
