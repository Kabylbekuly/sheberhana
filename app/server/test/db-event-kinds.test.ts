import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { CheckResult } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, listEvents } from "../src/db/tasks.ts";
import { insertRunnerExit, listRunnerExits } from "../src/db/runner-exits.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { eventKind } from "../src/core/event-kind.ts";

const T0 = "2026-11-25 10:00";
const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";

const OLD_EVENTS: [string, string][] = [
  ["kit-import", "взял в работу"],
  ["lead", "импорт из kit"],
  ["lead", "создана"],
  ["lead", "черновик снят, задача доступна исполнителям"],
  ["dev-1", "взял в работу"],
  ["rev-1", "взял на проверку"],
  ["sheber", "возвращена в new: без причины"],
  ["sheber", "проверка освобождена: процесс мёртв"],
  ["dev-1", "HOLD: вопрос к человеку"],
  ["lead", "HOLD: пауза с сайта"],
  ["lead", "HOLD: dev-1 завершился, не закрыв задачу"],
  ["dev-1", "HOLD: не удалось создать worktree /x"],
  ["dev-1", "HOLD: проверить нельзя: нет ветки"],
  ["dev-1", "HOLD: проверяющий rev-1 завершился, не вынеся решения"],
  ["sheber", "HOLD: проверка вернула 3 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека"],
  ["lead", "снята с hold, вернулась в new"],
  ["sheber", "закрытие отклонено: проверка из поля check не прошла"],
  ["dev-1", "готово, ждёт проверки, проверка check прошла"],
  ["sheber", "переведена на проверку: закрыта без проверки"],
  ["dev-1", "готово, проверка check прошла"],
  ["rev-1", "ОДОБРЕНО: без замечаний"],
  ["rev-1", "ВОЗВРАЩЕНА С ПРОВЕРКИ: нет теста"],
  ["sheber", "влита в main (коммит abc), ветка и рабочая копия удалены"],
  ["sheber", "СЛИЯНИЕ НЕ ПРОШЛО: конфликт"],
  ["dev-1", "расход запуска: $1"],
  ["rev-1", "расход проверки: $1"],
  ["dev-1", "hold: строчными"],
  ["dev-1", "просто заметка"],
];

test("база версии 5: миграция 6 размечает старые события тем же правилом, что eventKind", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 5));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", T0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated)
     VALUES (1, 'SPR-1-A-X', 'x', 1, 'A', 'P1', 'new', 'task/SPR-1-A-X', ?, ?)`,
  ).run(T0, T0);
  const ins = db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text) VALUES (1, 'SPR-1-A-X', ?, ?, ?)");
  for (const [who, text] of OLD_EVENTS) ins.run(T0, who, text);
  assert.deepEqual(migrate(db), { from: 5, to: MIGRATIONS.length });
  const rows = db.prepare("SELECT who, text, kind FROM task_events ORDER BY id").all();
  assert.equal(rows.length, OLD_EVENTS.length);
  const kinds = new Set<string>();
  for (const r of rows) {
    assert.equal(r.kind, eventKind(String(r.text), String(r.who)), `${r.who} · ${r.text}`);
    kinds.add(String(r.kind));
  }
  assert.ok(kinds.size >= 20, "покрыты все виды");
  assert.equal(listEvents(db, 1, "SPR-1-A-X")[0]!.kind, "import");
  db.close();
});

test("свежая база: таблица runner_exits и индексы есть", () => {
  const db = openDb(":memory:");
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE name IN ('runner_exits', 'task_events_time', 'runs_finished', 'runner_exits_name', 'runner_exits_time')")
    .all()
    .map((r) => r.name);
  assert.equal(names.length, 5);
  db.close();
});

function setup(check = "npm test") {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: "Задача", scope: [`src/${id}.ts`], complexity: "normal" }));
  const kinds = (id: string) => listEvents(db, pid, id).map((e) => e.kind);
  return { db, pid, board, mk, kinds };
}

const guards = (res: CheckResult) => ({ isClean: async () => true, check: async () => res });

test("доска пишет явный вид: take, note, usage, hold по источнику, done, approve, reject, bounce", async () => {
  const s = setup();
  s.mk("SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "dev-1");
  s.board.note(s.pid, "SPR-1-A-ONE", "dev-1", "шаг");
  // явный вид сильнее разбора текста
  s.board.note(s.pid, "SPR-1-A-ONE", "dev-1", "расход запуска: что-то", "note");
  s.board.note(s.pid, "SPR-1-A-ONE", "dev-1", "любой текст", "usage");
  s.board.hold(s.pid, "SPR-1-A-ONE", "вопрос");
  s.board.resume(s.pid, "SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "dev-1");
  s.board.hold(s.pid, "SPR-1-A-ONE", "вопрос", "agent");
  s.board.resume(s.pid, "SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "dev-1");
  s.board.hold(s.pid, "SPR-1-A-ONE", "пауза с сайта", "owner");
  s.board.resume(s.pid, "SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "dev-1");
  s.board.hold(s.pid, "SPR-1-A-ONE", "обычная фраза", "auto");
  assert.deepEqual(s.kinds("SPR-1-A-ONE"), [
    "created", "take", "note", "note", "usage", "hold", "resume", "take", "hold", "resume", "take", "hold_owner", "resume",
    "take", "hold_auto",
  ]);
  const texts = listEvents(s.db, s.pid, "SPR-1-A-ONE").map((e) => e.text);
  assert.equal(texts.at(-1), "HOLD: обычная фраза");

  s.mk("SPR-1-A-TWO");
  s.board.take(s.pid, "SPR-1-A-TWO", "dev-1");
  s.board.update(s.pid, "SPR-1-A-TWO", { body: DONE_BODY });
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-TWO", { review: true, guards: guards({ ok: false, skipped: false, output: "fail" }) }),
  );
  await s.board.done(s.pid, "SPR-1-A-TWO", { review: true, guards: guards({ ok: true, skipped: false, output: "ok" }) });
  s.board.reviewTake(s.pid, "rev-1", { id: "SPR-1-A-TWO" });
  s.board.reject(s.pid, "SPR-1-A-TWO", "rev-1", "нет теста", 0);
  assert.deepEqual(s.kinds("SPR-1-A-TWO"), ["created", "take", "check_failed", "to_review", "review_take", "reject", "hold_auto"]);

  s.mk("SPR-1-A-THREE");
  s.board.take(s.pid, "SPR-1-A-THREE", "dev-1");
  s.board.update(s.pid, "SPR-1-A-THREE", { body: DONE_BODY });
  await s.board.done(s.pid, "SPR-1-A-THREE", { review: true, guards: guards({ ok: true, skipped: false, output: "ok" }) });
  s.board.reviewTake(s.pid, "rev-1", { id: "SPR-1-A-THREE" });
  s.board.approve(s.pid, "SPR-1-A-THREE", "rev-1");
  s.board.bounce(s.pid, "SPR-1-A-THREE", "конфликт", "main");
  s.board.take(s.pid, "SPR-1-A-THREE", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-THREE", { review: false, guards: guards({ ok: true, skipped: false, output: "ok" }) });
  s.board.markMerged(s.pid, "SPR-1-A-THREE", "abc1234", "main");
  assert.deepEqual(s.kinds("SPR-1-A-THREE"), [
    "created", "take", "to_review", "review_take", "approve", "bounced", "take", "done", "merged",
  ]);
  s.db.close();
});

test("addEvent без вида размечает разбором текста (импорт из kit)", () => {
  const s = setup();
  s.mk("SPR-1-A-KIT");
  assert.equal(addEvent(s.db, s.pid, "SPR-1-A-KIT", T0, "kit-import", "взял в работу").kind, "import");
  assert.equal(addEvent(s.db, s.pid, "SPR-1-A-KIT", T0, "dev-1", "HOLD: вопрос").kind, "hold");
  assert.equal(addEvent(s.db, s.pid, "SPR-1-A-KIT", T0, "dev-1", "что-то", "approve").kind, "approve");
  s.db.close();
});

test("runner_exits: запись, вид по причине, фильтры, новые сначала, каскад при удалении проекта", () => {
  const db = openDb(":memory:");
  const a = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/a" }), T0);
  const b = insertProject(db, CreateProjectSchema.parse({ name: "b", path: "/tmp/b" }), T0);
  db.prepare("INSERT INTO agents (name, role, engine) VALUES ('ag', 'worker', 'claude')").run();
  const agentId = Number(db.prepare("SELECT id FROM agents WHERE name = 'ag'").get()!.id);

  const e1 = insertRunnerExit(db, { project_id: a.id, name: "dev-1", time: "2026-11-25 10:00:00", reason: "остановлен" });
  assert.equal(e1.kind, "stopped");
  assert.equal(e1.agent_id, undefined);
  const e2 = insertRunnerExit(db, {
    project_id: a.id,
    name: "ag",
    agent_id: agentId,
    time: "2026-11-25 10:01:00",
    reason: "потолок агента: $2 из $2. Новых задач не беру",
  });
  assert.equal(e2.kind, "budget");
  assert.equal(e2.agent_id, agentId);
  const e3 = insertRunnerExit(db, { project_id: a.id, name: "dev-2", time: "2026-11-25 10:02:00", reason: "ОШИБКА ЗАПУСКА: x" });
  assert.equal(e3.kind, "error");
  const e4 = insertRunnerExit(db, { project_id: b.id, name: "dev-1", time: "2026-11-25 10:03:00", reason: "задач больше нет, выхожу" });
  assert.equal(e4.kind, "finished");
  const e5 = insertRunnerExit(db, { project_id: b.id, name: "dev-9", time: "2026-11-25 10:04:00", reason: "что угодно", kind: "error" });
  assert.equal(e5.kind, "error");

  assert.deepEqual(listRunnerExits(db).map((e) => e.id), [e5.id, e4.id, e3.id, e2.id, e1.id]);
  assert.deepEqual(listRunnerExits(db, { projectId: a.id }), [e3, e2, e1]);
  assert.deepEqual(listRunnerExits(db, { kind: "error" }).map((e) => e.id), [e5.id, e3.id]);
  assert.deepEqual(listRunnerExits(db, { projectId: a.id, limit: 1 }), [e3]);
  assert.throws(() =>
    db.prepare("INSERT INTO runner_exits (project_id, name, time, kind, reason) VALUES (?, 'x', ?, 'bad', 'r')").run(a.id, T0),
  );

  db.prepare("DELETE FROM agents WHERE id = ?").run(agentId);
  assert.equal(listRunnerExits(db, { projectId: a.id }).find((e) => e.id === e2.id)!.agent_id, undefined);
  db.prepare("DELETE FROM projects WHERE id = ?").run(a.id);
  assert.deepEqual(listRunnerExits(db).map((e) => e.id), [e5.id, e4.id]);
  db.close();
});
