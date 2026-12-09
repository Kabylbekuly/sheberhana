import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AutopilotDecision } from "@sheberhana/shared";
import { actOwnerTodo, undoOwnerTodo } from "../src/autopilot/act-human.ts";
import type { ActHumanDeps } from "../src/autopilot/act-human.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { depsState } from "../src/core/rules.ts";
import { openDb } from "../src/db/index.ts";
import { listOwnerTodos } from "../src/db/owner-todos.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listTasks } from "../src/db/tasks.ts";
import { gitOk } from "../src/git/exec.ts";

// Действие close_owner_todo (SPR-72-SERVER-HOLD_ROUTER): настоящий git-репозиторий — коммиты ветки задачи
// решают, закрывать без слияния (merged "-") или обычным слиянием. Отмена — undoOwnerTodo.

type T = { after: (fn: () => void | Promise<void>) => void };

const A = "SPR-1-SERVER-HUMAN";
const DEP = "SPR-1-SERVER-DEP";
const T0 = "2026-12-09 09:00";
const QUESTION = "оплатить подписку и проверить сайт в своём аккаунте";
const OPTIONS = ["Сделано", "Не нужно"];
const BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";

async function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-act-human-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const g = (...args: string[]) => gitOk(repo, args);
  await g("init", "-q", ".");
  await g("config", "user.email", "t@t");
  await g("config", "user.name", "t");
  await g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  await g("add", "-A");
  await g("commit", "-qm", "init");
  await g("branch", "-M", "main");

  const db = openDb(":memory:");
  let minute = 0;
  const boardNow = () => {
    const m = minute++;
    return `2026-12-09 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const board = createBoard({ db, bus: new EventBus(), now: boardNow });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "" }), T0).id;
  const deps: ActHumanDeps = { db, board };
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: BODY, ...extra }));
  /** Пауза-вопрос исполнителя: задача взята и sheber ask. */
  const asked = (id = A, question = QUESTION, options = OPTIONS) => {
    mk(id);
    board.take(pid, id, "dev-1");
    board.ask(pid, id, { question, options });
  };
  const decision = (id = A): AutopilotDecision => ({
    action: "close_owner_todo",
    item_kind: "question",
    item_key: `question:${id}:1`,
    project_id: pid,
    task_id: id,
    reason: "нужен человек в реальном мире",
  });
  /** Коммит в ветке задачи: работа есть — слияние обычное. */
  const commitOnBranch = async (id = A) => {
    await g("branch", `task/${id}`, "main");
    await g("checkout", "-q", `task/${id}`);
    fs.writeFileSync(path.join(repo, `work-${id}.txt`), "работа\n");
    await g("add", "-A");
    await g("commit", "-qm", "работа по задаче");
    await g("checkout", "-q", "main");
  };
  const events = (id = A) => getTaskDetail(db, pid, id)!.events;
  const questionRow = (id = A) =>
    db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
      | { question: string; options: string; details: string }
      | undefined;
  return { db, pid, board, deps, repo, g, mk, asked, decision, commitOnBranch, events, questionRow };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);
const badRequest = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "bad_request" && re.test(e.message);

test("без коммитов: done с merged \"-\", событие «осталось владельцу», пункт в делах, зависимая не блокируется", async (t) => {
  const s = await setup(t);
  s.asked();
  s.mk(DEP, { depends_on: [A] });
  const res = await actOwnerTodo(s.deps, s.decision());
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "done");
  assert.equal(task.merged, "-");
  assert.equal(task.hold_reason ?? "", "");
  assert.ok(s.events().some((e) => e.kind === "done" && e.text.includes(`осталось владельцу: ${QUESTION}`)));
  assert.ok(s.events().some((e) => e.who === AUTOPILOT_WHO && e.text.startsWith("автопилот: нужен человек в реальном мире")));
  assert.equal(s.questionRow(), undefined);
  const todos = listOwnerTodos(s.db, s.pid);
  assert.equal(todos.length, 1);
  assert.equal(todos[0]!.task_id, A);
  assert.equal(todos[0]!.text, `осталось владельцу: ${QUESTION}`);
  assert.equal(todos[0]!.done_at, null);
  assert.match(res.text, /осталось владельцу/);
  // зависимая задача доступна: закрытие без слияния её не ждёт
  const dep = getTask(s.db, s.pid, DEP)!;
  assert.deepEqual(depsState(dep, listTasks(s.db, s.pid)).waiting, []);
});

test("с коммитами ветки: done без merged \"-\" — дальше обычное слияние, пункт владельца есть", async (t) => {
  const s = await setup(t);
  s.asked();
  await s.commitOnBranch();
  const res = await actOwnerTodo(s.deps, s.decision());
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "done");
  assert.notEqual(task.merged, "-");
  assert.equal(task.merged ?? "", "");
  assert.match(res.text, /коммитов в ветке: 1, слияние обычное/);
  assert.equal(listOwnerTodos(s.db, s.pid).length, 1);
  // зависимая ждёт слияния, как у обычной закрытой задачи
  s.mk(DEP, { depends_on: [A] });
  assert.deepEqual(depsState(getTask(s.db, s.pid, DEP)!, listTasks(s.db, s.pid)).waiting, [A]);
});

test("отмена: пункт удалён, задача снова hold с тем же вопросом и вариантами, merged снят", async (t) => {
  const s = await setup(t);
  s.asked();
  const res = await actOwnerTodo(s.deps, s.decision());
  const undoRes = undoOwnerTodo(s.deps, { project_id: s.pid, undo: res.undo });
  assert.match(undoRes.text, /решение отменено владельцем/);
  assert.deepEqual(listOwnerTodos(s.db, s.pid), []);
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "hold");
  assert.equal(task.merged ?? "", "");
  const row = s.questionRow();
  assert.ok(row);
  assert.equal(row.question, QUESTION);
  assert.deepEqual(JSON.parse(row.options), OPTIONS);
  // последним событием остаётся пауза — пункт «Ждёт меня» прежнего вида
  assert.equal(s.events().at(-1)!.kind, "hold");
});

test("отмена после настоящего слияния — conflict, пункт и задача не тронуты", async (t) => {
  const s = await setup(t);
  s.asked();
  await s.commitOnBranch();
  const res = await actOwnerTodo(s.deps, s.decision());
  s.board.markMerged(s.pid, A, "abcdef1234567", "main");
  assert.throws(() => undoOwnerTodo(s.deps, { project_id: s.pid, undo: res.undo }), conflict(/уже влита — отменить решение нельзя/));
  assert.equal(listOwnerTodos(s.db, s.pid).length, 1);
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
});

test("пауза без вопроса (auto): причина из hold_reason, отмена возвращает ту же паузу того же вида", async (t) => {
  const s = await setup(t);
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  s.board.hold(s.pid, A, "нужно войти в аккаунт и подтвердить по почте", "auto");
  const res = await actOwnerTodo(s.deps, s.decision());
  assert.equal(res.undo.no_merge, true);
  assert.equal(listOwnerTodos(s.db, s.pid)[0]!.text, "осталось владельцу: нужно войти в аккаунт и подтвердить по почте");
  undoOwnerTodo(s.deps, { project_id: s.pid, undo: res.undo });
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "нужно войти в аккаунт и подтвердить по почте");
  assert.equal(s.events().at(-1)!.kind, "hold_auto");
});

test("отказ: задача не на паузе, нет task_id, задача не найдена, битые данные отмены", async (t) => {
  const s = await setup(t);
  s.mk(A);
  await assert.rejects(actOwnerTodo(s.deps, s.decision()), conflict(/уже не на паузе/));
  await assert.rejects(actOwnerTodo(s.deps, { ...s.decision(), task_id: undefined }), badRequest(/task_id/));
  await assert.rejects(actOwnerTodo(s.deps, s.decision("SPR-1-SERVER-GONE")), (e: unknown) => e instanceof BoardError && e.code === "not_found");
  assert.throws(() => undoOwnerTodo(s.deps, { project_id: s.pid, undo: null }), badRequest(/нет данных для отмены/));
  assert.throws(() => undoOwnerTodo(s.deps, { project_id: s.pid, undo: { task_id: A } }), badRequest(/нет данных для отмены/));
});

test("отмена: задача уже не done (взяли после возврата) — conflict без изменений", async (t) => {
  const s = await setup(t);
  s.asked();
  const res = await actOwnerTodo(s.deps, s.decision());
  undoOwnerTodo(s.deps, { project_id: s.pid, undo: res.undo });
  s.board.resume(s.pid, A);
  assert.throws(() => undoOwnerTodo(s.deps, { project_id: s.pid, undo: res.undo }), conflict(/уже в new/));
});

test("закрытие не прошло (открытая подзадача): пункт владельца не остаётся, задача на паузе", async (t) => {
  const s = await setup(t);
  s.asked();
  s.mk("SPR-1-SERVER-KID", { parent_id: A });
  await assert.rejects(actOwnerTodo(s.deps, s.decision()), conflict(/подзадач/));
  assert.deepEqual(listOwnerTodos(s.db, s.pid), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
});
