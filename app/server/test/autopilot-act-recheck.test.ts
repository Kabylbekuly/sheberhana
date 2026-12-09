import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AutopilotDecision } from "@sheberhana/shared";
import { actRecheck, undoRecheck } from "../src/autopilot/act-recheck.ts";
import type { ActRecheckDeps } from "../src/autopilot/act-recheck.ts";
import { QUOTE_NOTICE } from "../src/autopilot/act-retry.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listTasks, updateTask } from "../src/db/tasks.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import { NESTED_SANDBOX_MARK } from "../src/runner/check.ts";
import type { CheckResult } from "../src/runner/check.ts";
import { stillWorking } from "../src/runner/task-abort.ts";

const A = "SPR-1-SERVER-FLAKY";
const FIX = "SPR-1-SERVER-FULL_CHECK_FIX_202612071213";
const NOW = new Date("2026-12-09T12:34:00");
const NEW_FIX = "SPR-1-SERVER-SANDBOX_FIX_202612091234";

const markLine = `[sheberhana] отказ запуска: /usr/bin/${NESTED_SANDBOX_MARK} (SHEBERHANA_SANDBOXED=1), но что она наша, проверить нельзя`;
const nestedOutput = ["✖ nested one (5ms)", `  ${markLine}`, "✖ nested two (3ms)", `  ${markLine}`].join("\n");
const nestedRed: CheckResult = { ok: false, skipped: false, output: nestedOutput, failed: ["nested one", "nested two"] };
const mixedRed: CheckResult = {
  ok: false,
  skipped: false,
  output: ["✖ nested one (5ms)", `  ${markLine}`, "✖ real bug (2ms)", "  AssertionError: expected 1 to equal 2"].join("\n"),
  failed: ["nested one", "real bug"],
};
const green: CheckResult = { ok: true, skipped: false, output: "" };

function setup(projectExtra: Record<string, unknown> = {}) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test", ...projectExtra }), "2026-12-09 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], ...extra }));
  const held = (id: string, extra: Record<string, unknown> = {}, reason = "done падает только в песочнице") => {
    mk(id, extra);
    board.take(pid, id, "dev-1");
    return board.hold(pid, id, reason, "auto");
  };
  const events = (id: string) => getTaskDetail(db, pid, id)!.events;
  const auto = (id: string) => events(id).filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const decision = (d: Partial<AutopilotDecision> = {}): AutopilotDecision => ({
    action: "recheck_sandbox",
    item_kind: "hold",
    item_key: "k-recheck",
    project_id: pid,
    task_id: A,
    reason: "пауза про падение проверки в песочнице",
    ...d,
  });
  const calls: { dir: string; command: string; kind: string | undefined }[] = [];
  const deps = (res: CheckResult): ActRecheckDeps => ({
    db,
    board,
    check: async (dir, command, opts) => {
      calls.push({ dir, command, kind: opts?.kind });
      return res;
    },
    waitTaskFree: async () => null,
    now: () => NOW,
  });
  return { db, pid, board, mk, held, events, auto, decision, deps, calls };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);
const badRequest = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "bad_request" && re.test(e.message);

test("повтор в песочнице зелёный — задача done, событие «закрыто по правилу: повтор проверки прошёл»", async () => {
  const { db, pid, board, held, events, auto, decision, deps, calls } = setup();
  held(A);
  const res = await actRecheck(deps(green), decision());
  const t = getTask(db, pid, A)!;
  assert.equal(t.status, "done");
  assert.equal(t.hold_reason, undefined);
  const done = events(A).find((e) => e.kind === "done")!;
  assert.equal(done.text, "закрыто по правилу: повтор проверки прошёл");
  assert.deepEqual(auto(A), [res.text]);
  assert.match(res.text, /повтор проверки прошёл/);
  // повтор — в рабочей копии задачи, командой закрытия (check задачи пуст — команда проекта), в песочнице (runCheck)
  assert.deepEqual(calls, [{ dir: taskWorktree("/tmp/demo", A), command: "npm test", kind: "full" }]);
  assert.deepEqual(res.undo, { task_id: A, status: "done", hold_reason: "done падает только в песочнице", hold_source: "auto" });

  const back = undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  assert.equal(back.text, "автопилот: решение отменено владельцем");
  const u = getTask(db, pid, A)!;
  assert.equal(u.status, "hold");
  assert.equal(u.hold_reason, "done падает только в песочнице");
  assert.equal(events(A).at(-1)!.kind, "hold_auto");
});

test("команда повтора: check задачи важнее проекта; check_fast проекта — быстрая проверка с {main}", async () => {
  const s1 = setup();
  s1.held(A, { check: "npm run own" });
  await actRecheck(s1.deps(green), s1.decision());
  assert.deepEqual(s1.calls, [{ dir: taskWorktree("/tmp/demo", A), command: "npm run own", kind: "full" }]);

  const s2 = setup({ check_fast: "npm run check:related {main}" });
  s2.held(A);
  await actRecheck(s2.deps(green), s2.decision());
  assert.deepEqual(s2.calls, [{ dir: taskWorktree("/tmp/demo", A), command: "npm run check:related main", kind: "fast" }]);
});

test("красно только из-за вложенной песочницы — исходная done с записью, починка в new, отмена возвращает hold и old", async () => {
  const { db, pid, board, held, events, decision, deps } = setup();
  held(A);
  const res = await actRecheck(deps(nestedRed), decision());
  const t = getTask(db, pid, A)!;
  assert.equal(t.status, "done");
  const done = events(A).find((e) => e.kind === "done")!;
  assert.match(done.text, /^закрыто по правилу: в песочнице падает только из-за вложенной песочницы: nested one; nested two/);
  assert.ok(done.text.includes(NEW_FIX));

  const fix = getTask(db, pid, NEW_FIX)!;
  assert.equal(fix.status, "new");
  assert.equal(fix.sprint, 1);
  const body = getTaskDetail(db, pid, NEW_FIX)!.body;
  assert.ok(body.includes("- nested one\n- nested two"));
  assert.ok(body.includes(`Исходная задача: ${A}`));
  assert.ok(body.includes(QUOTE_NOTICE));
  const marked = body.split("\n").filter((l) => l.includes(markLine));
  assert.ok(marked.length > 0);
  assert.ok(marked.every((l) => l.startsWith("> ")), "отказ песочницы в теле починки — только цитатой");
  assert.equal(res.undo.fix_task_id, NEW_FIX);
  assert.equal(res.undo.status, "done");
  assert.match(res.text, new RegExp(`создана задача-починка ${NEW_FIX}`));

  const back = undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  assert.equal(back.text, "автопилот: решение отменено владельцем");
  assert.equal(getTask(db, pid, A)!.status, "hold");
  assert.equal(getTask(db, pid, A)!.hold_reason, "done падает только в песочнице");
  assert.equal(getTask(db, pid, NEW_FIX)!.status, "old");
  assert.equal(events(A).at(-1)!.kind, "hold_auto");
});

test("починка уже открыта — вторая не создаётся, заметка в открытую; отмена её не архивирует", async () => {
  const { db, pid, board, mk, held, auto, decision, deps } = setup();
  mk(FIX);
  held(A);
  const before = listTasks(db, pid).length;
  const res = await actRecheck(deps(nestedRed), decision());
  assert.equal(listTasks(db, pid).length, before);
  assert.equal(getTask(db, pid, A)!.status, "done");
  assert.equal(res.undo.fix_task_id, undefined);
  assert.ok(auto(FIX).some((x) => x.includes(`проверка ${A} падает только из-за вложенной песочницы: nested one; nested two`)));
  assert.match(res.text, new RegExp(`заметка в открытую починку ${FIX}`));
  undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  assert.equal(getTask(db, pid, FIX)!.status, "new");
});

test("красно и есть другие падения — задача new с заметкой «проверка падает — почини», починки нет", async () => {
  const { db, pid, board, held, events, auto, decision, deps } = setup();
  held(A);
  const res = await actRecheck(deps(mixedRed), decision());
  const t = getTask(db, pid, A)!;
  assert.equal(t.status, "new");
  assert.equal(t.owner, undefined);
  assert.ok(auto(A).some((x) => x.startsWith("проверка падает — почини: ") && x.includes("AssertionError: expected 1 to equal 2")));
  assert.equal(listTasks(db, pid).length, 1);
  assert.equal(res.undo.status, "new");
  assert.equal(res.undo.fix_task_id, undefined);
  assert.equal(events(A).at(-1)!.kind, "resume");

  // отмена возврата: задача снова на паузе с прежней причиной
  undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  assert.equal(getTask(db, pid, A)!.status, "hold");
  assert.equal(getTask(db, pid, A)!.hold_reason, "done падает только в песочнице");
});

test("красно без имён упавших тестов — тоже возврат исполнителю, не класс", async () => {
  const { db, pid, held, decision, deps } = setup();
  held(A);
  const res = await actRecheck(deps({ ok: false, skipped: false, output: `Killed\n${markLine}` }), decision());
  assert.equal(getTask(db, pid, A)!.status, "new");
  assert.equal(res.undo.status, "new");
  assert.equal(listTasks(db, pid).length, 1);
});

test("work с мёртвым исполнителем (check_failed): пауза с причиной отказа, повтор зелёный — done; отмена — hold", async () => {
  const { db, pid, board, mk, events, decision, deps } = setup();
  mk(A, { strict_tests: true });
  board.take(pid, A, "dev-1");
  board.update(pid, A, { body: "## Критерии готовности\n- [x] тест\n\n## Итог\nГотово" });
  await assert.rejects(
    board.done(pid, A, { review: false, guards: { isClean: async () => true, check: async () => mixedRed } }),
    conflict(/не закрыта/),
  );
  assert.equal(getTask(db, pid, A)!.status, "work");
  const refused = events(A).findLast((e) => e.kind === "check_failed")!.text;
  const res = await actRecheck(deps(green), decision({ item_kind: "check_failed" }));
  assert.equal(getTask(db, pid, A)!.status, "done");
  assert.equal(res.undo.hold_reason, refused);
  undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  const u = getTask(db, pid, A)!;
  assert.equal(u.status, "hold");
  assert.equal(u.hold_reason, refused);
});

test("живой исполнитель — отказ с его именем, задача и починка не тронуты, проверка не запускается", async () => {
  const { db, pid, held, auto, decision, deps, calls } = setup();
  held(A);
  const d = { ...deps(nestedRed), waitTaskFree: async () => "dev-1" };
  await assert.rejects(actRecheck(d, decision()), conflict(new RegExp(stillWorking("dev-1"))));
  assert.equal(getTask(db, pid, A)!.status, "hold");
  assert.deepEqual(calls, []);
  assert.deepEqual(auto(A), []);
  assert.equal(listTasks(db, pid).length, 1);
});

test("задача в work без waitTaskFree — отказ; в new — отказ; не recheck_sandbox — bad_request", async () => {
  const { db, pid, board, mk, held, decision, deps } = setup();
  mk(A);
  board.take(pid, A, "dev-1");
  const { waitTaskFree: _drop, ...noPool } = deps(green);
  await assert.rejects(actRecheck(noPool, decision()), conflict(/нельзя убедиться, что исполнитель мёртв/));
  assert.equal(getTask(db, pid, A)!.status, "work");

  const s2 = setup();
  s2.mk(A);
  await assert.rejects(actRecheck(s2.deps(green), s2.decision()), conflict(/в new/));
  await assert.rejects(actRecheck(s2.deps(green), s2.decision({ action: "merge" })), badRequest(/не повтор проверки/));
  await assert.rejects(actRecheck(s2.deps(green), s2.decision({ task_id: undefined })), badRequest(/task_id/));
});

test("пауза изменилась, пока шла проверка — решение не применено", async () => {
  const { db, pid, board, held, decision, deps } = setup();
  held(A);
  const d = {
    ...deps(green),
    check: async () => {
      board.resume(pid, A);
      return green;
    },
  };
  await assert.rejects(actRecheck(d, decision()), conflict(/пауза изменилась/));
  assert.equal(getTask(db, pid, A)!.status, "new");
});

test("отмена: задача уже влита — conflict, ничего не меняется", async () => {
  const { db, pid, board, held, decision, deps } = setup();
  held(A);
  const res = await actRecheck(deps(nestedRed), decision());
  updateTask(db, pid, A, { merged: "abc1234" });
  assert.throws(() => undoRecheck({ db, board }, { project_id: pid, undo: res.undo }), conflict(/уже влита/));
  assert.equal(getTask(db, pid, A)!.status, "done");
  assert.equal(getTask(db, pid, NEW_FIX)!.status, "new");
});

test("отмена: починка уже взята — остаётся, исходная снова hold; возврат уже взят — conflict", async () => {
  const { db, pid, board, held, decision, deps } = setup();
  held(A);
  const res = await actRecheck(deps(nestedRed), decision());
  board.take(pid, NEW_FIX, "dev-2");
  const back = undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  assert.match(back.text, /починка .* уже взята — оставлена/);
  assert.equal(getTask(db, pid, NEW_FIX)!.status, "work");
  assert.equal(getTask(db, pid, A)!.status, "hold");

  const s2 = setup();
  s2.held(A);
  const r2 = await actRecheck(s2.deps(mixedRed), s2.decision());
  s2.board.take(s2.pid, A, "dev-3");
  assert.throws(() => undoRecheck({ db: s2.db, board: s2.board }, { project_id: s2.pid, undo: r2.undo }), conflict(/уже в work/));
});

test("пауза-вопрос агента: отмена возвращает тот же вопрос с вариантами", async () => {
  const { db, pid, board, mk, events, decision, deps } = setup();
  mk(A);
  board.take(pid, A, "dev-1");
  board.ask(pid, A, { question: "тесты падают в песочнице — повторить?", options: ["Повторить", "Починить"] });
  const reason = getTask(db, pid, A)!.hold_reason;
  const res = await actRecheck(deps(green), decision());
  assert.deepEqual(res.undo.question, { question: "тесты падают в песочнице — повторить?", options: ["Повторить", "Починить"] });
  undoRecheck({ db, board }, { project_id: pid, undo: res.undo });
  assert.equal(getTask(db, pid, A)!.hold_reason, reason);
  const row = db.prepare("SELECT question, options FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, A) as
    | { question: string; options: string }
    | undefined;
  assert.equal(row?.question, "тесты падают в песочнице — повторить?");
  assert.deepEqual(JSON.parse(row!.options), ["Повторить", "Починить"]);
  assert.equal(events(A).at(-1)!.kind, "hold");
});

test("отмена без данных — bad_request; несуществующая задача — not_found", () => {
  const { db, pid, board } = setup();
  assert.throws(() => undoRecheck({ db, board }, { project_id: pid, undo: null }), badRequest(/нет данных/));
  assert.throws(
    () => undoRecheck({ db, board }, { project_id: pid, undo: { task_id: A, status: "done", hold_reason: "x", hold_source: "auto" } }),
    (e: unknown) => e instanceof BoardError && e.code === "not_found",
  );
});
