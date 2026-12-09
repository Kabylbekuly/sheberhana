import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { MergeResult, RoutingSettings } from "@sheberhana/shared";
import { createAutopilot } from "../src/autopilot/runner.ts";
import { ENV_RETRY_MAX } from "../src/autopilot/act-env.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { depsState } from "../src/core/rules.ts";
import { claimAction, finishAction, listActions, setAutopilot } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { listOwnerTodos } from "../src/db/owner-todos.ts";
import { insertPlan, updatePlan } from "../src/db/plans.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { setRouting } from "../src/db/routing.ts";
import { addEvent, getTask, getTaskDetail, listTasks } from "../src/db/tasks.ts";
import { gitOk } from "../src/git/exec.ts";
import { listAttention } from "../src/overview/attention.ts";

// Проход автопилота пауз (SPR-72-SERVER-HOLD_ROUTER): виды 1–6 дают по одной записи журнала, задача после
// прохода не hold; owner_only и низкая уверенность остаются владельцу; выключенный автопилот разбирает только паузы.

type T = { after: (fn: () => void | Promise<void>) => void };

const A = "SPR-1-SERVER-HOLD";
const ENGINES = { claude: {}, codex: {} };
const NO_RULES: RoutingSettings = { rules: { easy: null, normal: null, hard: null }, escalate_after: 2 };
const NOW = new Date(2026, 11, 9, 12, 0, 0);
const BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const NEW_BODY = "## Цель\nСделать экспорт отчёта.\n\n## Что сделать\n- [ ] кнопка";
const NEW_SCOPE = ["README.md"];

async function setup(t: T, opts: { enabled?: boolean; judgeQuestions?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-runner-holds-")));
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
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: boardNow });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "" }), "2026-12-09 09:00").id;
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  setAutopilot(db, pid, { enabled: opts.enabled !== false, ...(opts.judgeQuestions !== undefined ? { judge_questions: opts.judgeQuestions } : {}) });
  const merges: string[] = [];
  const mergeQueue = {
    async mergeOne(projectId: number, id: string): Promise<MergeResult> {
      merges.push(id);
      board.markMerged(projectId, id, "abcdef1234567", "main");
      return { id, result: "merged", sha: "abcdef1234567", message: "влита" };
    },
  };
  const judgeCalls: string[] = [];
  let judgeConfidence = 0.9;
  const ap = createAutopilot({
    db,
    board,
    bus,
    mergeQueue,
    listRunners: () => [],
    waitTaskFree: async () => null,
    engines: ENGINES,
    now: () => NOW,
    plansDir: path.join(root, "plans"),
    logsDir: path.join(root, "logs"),
    runJudge: async (_deps, input) => {
      judgeCalls.push(input.taskId);
      return { verdict: { option: 1, reason: "Первый вариант проще.", confidence: judgeConfidence } };
    },
    runPermissionJudge: async () => ({ verdict: { option: 1, reason: "Команда сборки, безопасна.", confidence: 0.9 } }),
    runCardLead: async () => ({ body: NEW_BODY, scope: NEW_SCOPE, reason: "Убрал противоречие.", confidence: 0.9 }),
    check: async () => ({ ok: true, skipped: false, output: "" }),
  });
  t.after(() => {
    ap.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: BODY, ...extra }));
  const asked = (question: string, options: string[] = [], id = A) => {
    mk(id);
    board.take(pid, id, "dev-1");
    board.ask(pid, id, { question, options });
  };
  const autoHold = (reason: string, id = A, extra: Record<string, unknown> = {}) => {
    mk(id, extra);
    board.take(pid, id, "dev-1");
    board.hold(pid, id, reason, "auto");
  };
  const closed = async (id: string) => {
    mk(id);
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { review: false, guards: OK });
  };
  const actions = () => listActions(db, pid).reverse();
  const items = () => listAttention(db, { runners: [], project: pid, now: NOW }).items;
  const auto = (id: string) => getTaskDetail(db, pid, id)!.events.filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const setConfidence = (c: number) => {
    judgeConfidence = c;
  };
  return { db, pid, board, ap, mk, asked, autoHold, closed, actions, items, auto, merges, judgeCalls, setConfidence, g };
}

test("вид 1 (question): судья отвечает — judge_answer ok, задача new, одна запись", async (t) => {
  const s = await setup(t);
  s.asked("Как назвать функцию?", ["fetchData", "loadData"]);
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "judge_answer");
  assert.equal(a!.status, "ok");
  assert.equal(s.judgeCalls.length, 1);
});

test("вид 2 (permission): judge_permission ok — команда разрешена, задача new", async (t) => {
  const s = await setup(t);
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  s.board.askPermission(s.pid, A, ["make all"]);
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok((getProject(s.db, s.pid)!.commands ?? []).includes("make all"));
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "judge_permission");
  assert.equal(a!.status, "ok");
});

test("вид 3 (env): retry_env ok — задача new на другом движке; после ENV_RETRY_MAX — repair_env с задачей-починкой", async (t) => {
  const s = await setup(t);
  s.autoHold("сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты", A, { engine: "codex" });
  await s.ap.tick();
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "new");
  assert.equal(task.engine, "claude");
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "retry_env");
  assert.equal(a!.status, "ok");

  // предел повторов по другой задаче: починка вместо повтора
  const B = "SPR-1-SERVER-ENVMAX";
  for (let i = 0; i < ENV_RETRY_MAX; i++) {
    const prev = claimAction(s.db, { project_id: s.pid, item_kind: "hold", action: "retry_env", item_key: `env:${i}`, task_id: B })!;
    finishAction(s.db, prev.id, "ok", "повтор", null, "");
  }
  s.autoHold("сбой окружения: не ставятся зависимости", B, { engine: "codex" });
  await s.ap.tick();
  const b = getTask(s.db, s.pid, B)!;
  assert.equal(b.status, "new");
  const repair = s.actions().find((x) => x.task_id === B && x.action === "repair_env");
  assert.ok(repair, "нет записи repair_env");
  assert.equal(repair.status, "ok");
  const fix = listTasks(s.db, s.pid).find((x) => x.id.includes("-SERVER-ENV_FIX_"));
  assert.ok(fix, "задача-починка не создана");
  assert.ok(b.depends_on.includes(fix.id));
});

test("вид 4 (card): rewrite_card ok — техлид переписал карточку, задача new", async (t) => {
  const s = await setup(t);
  s.autoHold("в карточке противоречие: цель требует одно, критерии другое");
  await s.ap.tick();
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "new");
  assert.deepEqual(task.scope, NEW_SCOPE);
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, NEW_BODY);
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "rewrite_card");
  assert.equal(a!.status, "ok");
});

test("вид 5 (sandbox_check): check_failed с мёртвым исполнителем — recheck_sandbox ok, задача done", async (t) => {
  const s = await setup(t);
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  addEvent(s.db, s.pid, A, "2026-12-09 10:30", "sheber", "проверка не прошла при закрытии", "check_failed");
  assert.ok(s.items().some((i) => i.kind === "check_failed" && i.task_id === A));
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "recheck_sandbox");
  assert.equal(a!.status, "ok");
});

test("вид 6 (human): close_owner_todo ok — done с «осталось владельцу», пункт в делах, зависимая доступна", async (t) => {
  const s = await setup(t);
  s.asked("оплатить подписку и проверить сайт в своём аккаунте", ["Сделано", "Не нужно"]);
  s.mk("SPR-1-SERVER-DEP", { depends_on: [A] });
  await s.ap.tick();
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "done");
  assert.equal(task.merged, "-");
  assert.ok(s.auto(A).some((x) => x.includes("осталось владельцу: оплатить подписку")));
  const todos = listOwnerTodos(s.db, s.pid);
  assert.equal(todos.length, 1);
  assert.equal(todos[0]!.task_id, A);
  const dep = getTask(s.db, s.pid, "SPR-1-SERVER-DEP")!;
  assert.deepEqual(depsState(dep, listTasks(s.db, s.pid)).waiting, []);
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "close_owner_todo");
  assert.equal(a!.status, "ok");
  assert.equal(a!.undoable, true);
  // отмена владельцем: пункт удалён, задача снова hold с тем же вопросом
  await s.ap.undo(a!.id, "owner");
  assert.deepEqual(listOwnerTodos(s.db, s.pid), []);
  const back = getTask(s.db, s.pid, A)!;
  assert.equal(back.status, "hold");
  assert.ok(s.items().some((i) => i.kind === "question" && i.task_id === A));
});

test("owner_only и низкая уверенность: задача остаётся hold с вопросом; после ответа владельца — new", async (t) => {
  const s = await setup(t);
  s.asked("нужен ключ API для внешнего сервиса — где взять?", ["Из хранилища", "Создать новый"]);
  await s.ap.tick();
  assert.deepEqual(s.actions(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.ok(s.items().some((i) => i.kind === "question" && i.task_id === A));
  s.board.answer(s.pid, A, { option: 1 });
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");

  const B = "SPR-1-SERVER-LOWCONF";
  s.setConfidence(0.5);
  s.asked("Как назвать функцию?", ["fetchData", "loadData"], B);
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, B)!.status, "hold");
  const failed = s.actions().find((x) => x.task_id === B)!;
  assert.equal(failed.action, "judge_answer");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /уверенность судьи 0.5 ниже 0.7/);
  assert.ok(s.items().some((i) => i.kind === "question" && i.task_id === B));
  s.board.answer(s.pid, B, { option: 2 });
  assert.equal(getTask(s.db, s.pid, B)!.status, "new");
});

test("judge_questions false: паузы остаются владельцу, как в SPR-71", async (t) => {
  const s = await setup(t, { judgeQuestions: false });
  s.asked("оплатить подписку и проверить сайт в своём аккаунте");
  s.autoHold("сбой окружения, повтор на другом движке не поможет", "SPR-1-SERVER-ENV");
  await s.closed("SPR-1-SERVER-DONE");
  await s.ap.tick();
  // паузы не тронуты, обычное влитие работает
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-ENV")!.status, "hold");
  assert.deepEqual(s.merges, ["SPR-1-SERVER-DONE"]);
  assert.deepEqual(s.actions().map((a) => a.action), ["merge"]);
});

test("автопилот выключен, judge_questions включён: разбираются только виды пауз, plan_ready и unmerged не трогаются", async (t) => {
  const s = await setup(t, { enabled: false, judgeQuestions: true });
  await s.closed("SPR-1-SERVER-DONE");
  const plan = insertPlan(s.db, { project_id: s.pid, goal: "план", kind: "task", engine: "claude", max_turns: 10, created: "2026-12-09 10:00:00" });
  updatePlan(s.db, plan.id, { status: "ready", updated: "2026-12-09 10:05:00" });
  s.asked("Как назвать функцию?", ["fetchData", "loadData"]);
  s.autoHold("сбой окружения, повтор на другом движке не поможет", "SPR-1-SERVER-ENV", { engine: "codex" });
  const kinds = s.items().map((i) => i.kind).sort();
  assert.ok(kinds.includes("plan_ready") && kinds.includes("unmerged"));
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-ENV")!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-DONE")!.status, "done");
  assert.deepEqual(s.merges, []);
  assert.deepEqual(s.actions().map((a) => a.action).sort(), ["judge_answer", "retry_env"]);
  assert.ok(s.items().some((i) => i.kind === "plan_ready"));
  assert.ok(s.items().some((i) => i.kind === "unmerged"));
});

test("new с пустым scope: rewrite_card с ключом scope:<id>:<updated>, повторный проход не дублирует", async (t) => {
  const s = await setup(t);
  s.mk(A, { scope: [] });
  const updated = getTask(s.db, s.pid, A)!.updated;
  await s.ap.tick();
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "new");
  assert.deepEqual(task.scope, NEW_SCOPE);
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "rewrite_card");
  assert.equal(a!.item_key, `scope:${A}:${updated}`);
  assert.equal(a!.status, "ok");
  await s.ap.tick();
  assert.equal(s.actions().length, 1);
});
