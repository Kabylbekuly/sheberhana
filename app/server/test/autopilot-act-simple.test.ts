import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AutopilotDecision, MergeResult, Plan, ServerEvent } from "@sheberhana/shared";
import { actSimple, undoSimple } from "../src/autopilot/act-simple.ts";
import type { ActSimpleDeps } from "../src/autopilot/act-simple.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { openDb } from "../src/db/index.ts";
import { getQuestion } from "../src/db/kb.ts";
import { getPlan, insertPlan, updatePlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, updateTask } from "../src/db/tasks.ts";
import { answerQuestion, askQuestion } from "../src/kb/questions.ts";
import { setPlanParallel, swarmInfo } from "../src/planning/swarm-store.ts";

const BODY = "## Цель\nВыгрузка отчёта.\n\n## Что сделать\n- [ ] кнопка\n\n## Критерии готовности\n- [ ] файл скачивается\n";
const T = "2026-12-02 10:00:00";
const A = "SPR-1-SERVER-DONE";

type MergeFake = (id: string, db: DatabaseSync, pid: number) => MergeResult;

function setup(mergeResult: MergeFake = (id) => ({ id, result: "merged", sha: "abcdef1234567", message: "влита" })) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), "2026-12-02 10:00").id;
  const board = createBoard({ db, bus });
  const merges: { pid: number; id: string; automatic: boolean | undefined; status: string | undefined }[] = [];
  const mergeQueue = {
    async mergeOne(projectId: number, id: string, automatic?: boolean): Promise<MergeResult> {
      merges.push({ pid: projectId, id, automatic, status: getTask(db, projectId, id)?.status });
      return mergeResult(id, db, projectId);
    },
  };
  const started: Plan[] = [];
  const deps: ActSimpleDeps = { db, board, bus, mergeQueue, swarm: { start: (p: Plan) => void started.push(p) } };
  const decision = (d: Partial<AutopilotDecision> & Pick<AutopilotDecision, "action">): AutopilotDecision => ({
    item_kind: "review_waiting",
    item_key: `k-${d.action}`,
    project_id: pid,
    reason: "все проверки зелёные",
    ...d,
  });
  const auto = (id: string) => getTaskDetail(db, pid, id)!.events.filter((e) => e.who === AUTOPILOT_WHO);
  const plan = (kind: "tasks" | "task" = "tasks") =>
    insertPlan(db, { project_id: pid, goal: "отчёты", kind, engine: "claude", max_turns: 50, created: T });
  const draft = (planId: number, id: string, extra: Record<string, unknown> = {}) =>
    board.create(
      pid,
      CreateTaskSchema.parse({ id, title: `Задача ${id}`, area: "SERVER", scope: [`app/${id}.ts`], body: BODY, draft: true, ...extra }),
      { planId },
    );
  const ready = (planId: number) => updatePlan(db, planId, { status: "ready", updated: T });
  return { db, bus, events, pid, board, deps, merges, started, decision, auto, plan, draft, ready };
}

const err = (code: string, re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === code && re.test(e.message);

test("answer_kb_question: ответ от autopilot, undo открывает вопрос снова", async () => {
  const s = setup();
  const q = askQuestion(s.db, s.pid, { text: "Какая база?" }, "lead");
  const res = await actSimple(s.deps, s.decision({ action: "answer_kb_question", item_kind: "kb_question", question_id: q.id, answer: "  SQLite  ", reason: "выбор техлида" }));
  const a = getQuestion(s.db, q.id)!;
  assert.equal(a.status, "answered");
  assert.equal(a.answer, "SQLite");
  assert.equal(a.answered_by, "autopilot");
  assert.deepEqual(res.undo, { question_id: q.id });
  assert.equal(res.text, `автопилот ответил на вопрос №${q.id}: SQLite — выбор техлида`);
  assert.ok(s.events.some((e) => e.type === "kb.changed" && e.project_id === s.pid));

  s.events.length = 0;
  const back = undoSimple(s.deps, { project_id: s.pid, action: "answer_kb_question", undo: res.undo });
  assert.match(back.text, /снова открыт/);
  const o = getQuestion(s.db, q.id)!;
  assert.equal(o.status, "open");
  assert.equal(o.answer, "");
  assert.equal(o.answered_by, null);
  assert.equal(o.answered, null);
  assert.ok(s.events.some((e) => e.type === "kb.changed"));
  // повторная отмена: вопрос уже открыт
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "answer_kb_question", undo: res.undo }), err("conflict", /уже открыт/));
});

test("answer_kb_question: отмена после ответа владельца отказывает и ответ не трогает", async () => {
  const s = setup();
  const q = askQuestion(s.db, s.pid, { text: "Какая база?" }, "lead");
  const res = await actSimple(s.deps, s.decision({ action: "answer_kb_question", question_id: q.id, answer: "SQLite" }));
  answerQuestion(s.db, s.pid, q.id, "Postgres", { kind: "owner", name: "owner" });
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "answer_kb_question", undo: res.undo }), err("conflict", /переответил owner/));
  assert.equal(getQuestion(s.db, q.id)!.answer, "Postgres");
});

test("answer_kb_question: без question_id, чужой проект и пустой ответ — отказ", async () => {
  const s = setup();
  await assert.rejects(actSimple(s.deps, s.decision({ action: "answer_kb_question", answer: "x" })), err("bad_request", /question_id/));
  const q = askQuestion(s.db, s.pid, { text: "Какая база?" }, "lead");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "answer_kb_question", question_id: q.id, project_id: s.pid + 1, answer: "x" })), err("not_found", /Вопрос/));
  await assert.rejects(actSimple(s.deps, s.decision({ action: "answer_kb_question", question_id: q.id })), err("bad_request", /Пустой ответ/));
  assert.equal(getQuestion(s.db, q.id)!.status, "open");
});

test("approve_plan: план утверждён, задачи опубликованы с заметкой; отмена — план ready, задачи draft", async () => {
  const s = setup();
  const p = s.plan();
  s.draft(p.id, "SPR-1-SERVER-B");
  s.draft(p.id, "SPR-1-SERVER-A");
  s.ready(p.id);
  const res = await actSimple(s.deps, s.decision({ action: "approve_plan", item_kind: "plan_ready", plan_id: p.id }));
  assert.equal(getPlan(s.db, p.id)!.status, "approved");
  assert.notEqual(swarmInfo(s.db, p.id).approved_at, null);
  assert.deepEqual(res.undo, { plan_id: p.id, published: ["SPR-1-SERVER-A", "SPR-1-SERVER-B"] });
  for (const id of ["SPR-1-SERVER-A", "SPR-1-SERVER-B"]) {
    assert.equal(getTask(s.db, s.pid, id)!.status, "new");
    assert.deepEqual(s.auto(id).map((e) => e.text), [`план №${p.id} утверждён автопилотом: все проверки зелёные`]);
  }
  assert.equal(s.started.length, 0, "не рой — swarm.start не зовётся");
  assert.match(res.text, /опубликовано задач: 2/);

  s.events.length = 0;
  const back = undoSimple(s.deps, { project_id: s.pid, action: "approve_plan", undo: res.undo });
  assert.equal(back.text, `автопилот: утверждение плана №${p.id} отменено владельцем`);
  assert.equal(getPlan(s.db, p.id)!.status, "ready");
  assert.equal(swarmInfo(s.db, p.id).approved_at, null);
  for (const id of ["SPR-1-SERVER-A", "SPR-1-SERVER-B"]) {
    assert.equal(getTask(s.db, s.pid, id)!.status, "draft");
    assert.equal(s.auto(id).at(-1)!.text, back.text);
  }
  assert.ok(s.events.some((e) => e.type === "plan.changed" && e.plan.id === p.id && e.plan.status === "ready"));
  const changed = s.events.filter((e) => e.type === "task.changed" && e.task.status === "draft").map((e) => (e as { task: { id: string } }).task.id);
  assert.deepEqual(changed.sort(), ["SPR-1-SERVER-A", "SPR-1-SERVER-B"]);

  // после отмены план можно утвердить снова
  const again = await actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id }));
  assert.equal(getPlan(s.db, p.id)!.status, "approved");
  assert.deepEqual((again.undo as { published: string[] }).published, ["SPR-1-SERVER-A", "SPR-1-SERVER-B"]);
});

test("approve_plan: отмена отказывает, когда задача плана уже в work, и ничего не меняет", async () => {
  const s = setup();
  const p = s.plan();
  s.draft(p.id, "SPR-1-SERVER-A");
  s.draft(p.id, "SPR-1-SERVER-B");
  s.ready(p.id);
  const res = await actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id }));
  s.board.take(s.pid, "SPR-1-SERVER-B", "dev-1");
  assert.throws(
    () => undoSimple(s.deps, { project_id: s.pid, action: "approve_plan", undo: res.undo }),
    err("conflict", /^задачи плана уже взяты — отменить нельзя$/),
  );
  assert.equal(getPlan(s.db, p.id)!.status, "approved");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-A")!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-B")!.status, "work");
  assert.equal(s.auto("SPR-1-SERVER-A").length, 1, "заметки отмены нет");
});

test("approve_plan: отмена отказывает, когда задача в new, но уже с исполнителем", async () => {
  const s = setup();
  const p = s.plan();
  s.draft(p.id, "SPR-1-SERVER-A");
  s.ready(p.id);
  const res = await actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id }));
  updateTask(s.db, s.pid, "SPR-1-SERVER-A", { owner: "dev-1" });
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "approve_plan", undo: res.undo }), err("conflict", /уже взяты/));
  assert.equal(getPlan(s.db, p.id)!.status, "approved");
});

test("approve_plan: рой запускает swarm.start утверждённым планом", async () => {
  const s = setup();
  const p = s.plan("task");
  setPlanParallel(s.db, p.id, 2);
  const main = "SPR-1-SERVER-MAIN";
  s.draft(p.id, main);
  s.draft(p.id, "SPR-1-SERVER-SUB1", { parent_id: main });
  s.draft(p.id, "SPR-1-SERVER-SUB2", { parent_id: main });
  s.ready(p.id);
  const res = await actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id }));
  assert.equal(getPlan(s.db, p.id)!.status, "approved");
  assert.equal(s.started.length, 1);
  assert.equal(s.started[0]!.id, p.id);
  assert.equal(s.started[0]!.status, "approved");
  assert.equal((res.undo as { published: string[] }).published.length, 3);
});

function swarmPlan(s: ReturnType<typeof setup>) {
  const p = s.plan("task");
  setPlanParallel(s.db, p.id, 2);
  s.draft(p.id, "SPR-1-SERVER-MAIN");
  s.draft(p.id, "SPR-1-SERVER-SUB1", { parent_id: "SPR-1-SERVER-MAIN" });
  s.ready(p.id);
  return p;
}

test("approve_plan: swarm.start бросает — утверждение откатывается, наружу исходная ошибка", async () => {
  const s = setup();
  const p = swarmPlan(s);
  const boom = new Error("рой не стартовал");
  s.deps.swarm = {
    start: () => {
      throw boom;
    },
  };
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id })), (e) => e === boom);
  assert.equal(getPlan(s.db, p.id)!.status, "ready");
  assert.equal(swarmInfo(s.db, p.id).approved_at, null);
  for (const id of ["SPR-1-SERVER-MAIN", "SPR-1-SERVER-SUB1"]) {
    assert.equal(getTask(s.db, s.pid, id)!.status, "draft");
    assert.deepEqual(s.auto(id).map((e) => e.text), [`автопилот: рой плана №${p.id} не запустился — утверждение отменено`]);
  }
});

test("approve_plan: рой успел взять задачу и упал — план остаётся утверждённым, наружу ошибка запуска", async () => {
  const s = setup();
  const p = swarmPlan(s);
  const boom = new Error("рой упал на второй задаче");
  s.deps.swarm = {
    start: () => {
      s.board.take(s.pid, "SPR-1-SERVER-SUB1", "dev-1");
      throw boom;
    },
  };
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id })), (e) => e === boom);
  assert.equal(getPlan(s.db, p.id)!.status, "approved");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-MAIN")!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-SUB1")!.status, "work");
});

test("approve_plan: план не в ready, чужой проект, без plan_id — отказ", async () => {
  const s = setup();
  const p = s.plan();
  s.draft(p.id, "SPR-1-SERVER-A");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id })), err("conflict", /ждёт утверждения/));
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_plan", plan_id: p.id, project_id: s.pid + 1 })), err("not_found", /План/));
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_plan" })), err("bad_request", /plan_id/));
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-A")!.status, "draft");
});

function doneTask(s: ReturnType<typeof setup>, status: "done" | "review", reviewer?: string): void {
  s.board.create(s.pid, CreateTaskSchema.parse({ id: A, title: "Задача", scope: ["src/a.ts"] }));
  updateTask(s.db, s.pid, A, { status, owner: "dev-1", ...(reviewer ? { reviewer } : {}) });
}

test("merge: mergeOne(pid, id, true), заметка от autopilot, undo = null", async () => {
  const s = setup();
  doneTask(s, "done");
  const res = await actSimple(s.deps, s.decision({ action: "merge", task_id: A }));
  assert.deepEqual(s.merges, [{ pid: s.pid, id: A, automatic: true, status: "done" }]);
  assert.equal(res.undo, null);
  assert.equal(res.text, "автопилот: влита (abcdef1) — все проверки зелёные");
  assert.deepEqual(s.auto(A).map((e) => e.text), [res.text]);
});

test("merge: результат skipped — ошибка с текстом MergeResult.message, заметки нет", async () => {
  const s = setup((id) => ({ id, result: "skipped", message: `${id} не в done/ — влить можно только закрытую задачу` }));
  doneTask(s, "done");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "merge", task_id: A })), err("conflict", /^SPR-1-SERVER-DONE не в done\/ — влить можно только закрытую задачу$/));
  assert.equal(s.merges.length, 1);
  assert.equal(s.auto(A).length, 0);
});

test("merge: результат bounced — тоже ошибка", async () => {
  const s = setup((id) => ({ id, result: "bounced", message: "конфликт слияния" }));
  doneTask(s, "done");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "merge", task_id: A })), err("conflict", /^конфликт слияния$/));
});

test("approve_merge: review → done событием от autopilot, затем mergeOne", async () => {
  const s = setup();
  doneTask(s, "review");
  const res = await actSimple(s.deps, s.decision({ action: "approve_merge", task_id: A }));
  assert.deepEqual(s.merges, [{ pid: s.pid, id: A, automatic: true, status: "done" }]);
  const t = getTask(s.db, s.pid, A)!;
  assert.equal(t.status, "done");
  assert.equal(t.reviewer, AUTOPILOT_WHO);
  const ev = s.auto(A);
  assert.equal(ev[0]!.kind, "approve");
  assert.equal(ev[0]!.text, "ОДОБРЕНО: автопилот: все проверки зелёные");
  assert.equal(ev[1]!.text, res.text);
  assert.equal(res.text, "автопилот: одобрена и влита (abcdef1) — все проверки зелёные");
  assert.equal(res.undo, null);
});

test("approve_merge: задачу проверяет другой — отказ approve, mergeOne не зовётся", async () => {
  const s = setup();
  doneTask(s, "review", "rev-1");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_merge", task_id: A })), err("forbidden", /проверяет rev-1/));
  assert.equal(s.merges.length, 0);
  assert.equal(getTask(s.db, s.pid, A)!.status, "review");
});

test("approve_merge: слияние skipped — одобрение откатывается, задача снова в review без проверяющего", async () => {
  const s = setup((id) => ({ id, result: "skipped", message: "ждёт линз" }));
  doneTask(s, "review");
  s.events.length = 0;
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_merge", task_id: A })), err("conflict", /^ждёт линз$/));
  assert.deepEqual(s.merges, [{ pid: s.pid, id: A, automatic: true, status: "done" }]);
  const t = getTask(s.db, s.pid, A)!;
  assert.equal(t.status, "review");
  assert.equal(t.reviewer ?? "", "", "проверяющий autopilot снят");
  const ev = s.auto(A);
  assert.equal(ev[0]!.kind, "approve");
  assert.equal(ev.at(-1)!.text, "автопилот: слияние не прошло — одобрение отменено, задача снова на проверке: ждёт линз");
  const last = s.events.filter((e) => e.type === "task.changed").at(-1) as { task: { status: string } };
  assert.equal(last.task.status, "review");
});

test("approve_merge: проверяющим уже был autopilot — после отката он и остаётся", async () => {
  const s = setup((id) => ({ id, result: "bounced", message: "конфликт слияния" }));
  doneTask(s, "review", AUTOPILOT_WHO);
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_merge", task_id: A })), err("conflict", /^конфликт слияния$/));
  const t = getTask(s.db, s.pid, A)!;
  assert.equal(t.status, "review");
  assert.equal(t.reviewer, AUTOPILOT_WHO);
});

test("approve_merge: mergeOne бросает — одобрение откатывается, наружу исходная ошибка", async () => {
  const boom = new Error("git упал");
  const s = setup(() => {
    throw boom;
  });
  doneTask(s, "review");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_merge", task_id: A })), (e) => e === boom);
  assert.equal(getTask(s.db, s.pid, A)!.status, "review");
  assert.match(s.auto(A).at(-1)!.text, /одобрение отменено, задача снова на проверке: git упал$/);
});

test("approve_merge: слияние вернуло задачу в work — откат её не трогает", async () => {
  const s = setup((id, db, pid) => {
    updateTask(db, pid, id, { status: "work" });
    return { id, result: "bounced", message: "проверка упала" };
  });
  doneTask(s, "review");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_merge", task_id: A })), err("conflict", /^проверка упала$/));
  assert.equal(getTask(s.db, s.pid, A)!.status, "work");
  assert.equal(s.auto(A).length, 1, "только событие одобрения, без заметки отката");
});

test("merge без одобрения: слияние не прошло — задача остаётся в done", async () => {
  const s = setup((id) => ({ id, result: "skipped", message: "ждёт линз" }));
  doneTask(s, "done");
  await assert.rejects(actSimple(s.deps, s.decision({ action: "merge", task_id: A })), err("conflict", /^ждёт линз$/));
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
});

test("approve_merge и merge без task_id — отказ", async () => {
  const s = setup();
  await assert.rejects(actSimple(s.deps, s.decision({ action: "approve_merge" })), err("bad_request", /task_id/));
  await assert.rejects(actSimple(s.deps, s.decision({ action: "merge" })), err("bad_request", /task_id/));
  assert.equal(s.merges.length, 0);
});

test("чужие действия и отмены: не простое действие, влитие и пустые данные отмены — отказ", async () => {
  const s = setup();
  await assert.rejects(actSimple(s.deps, s.decision({ action: "retry_strong", task_id: A })), err("bad_request", /не простое действие/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "merge", undo: null }), err("bad_request", /merge не отменяется/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "answer_kb_question", undo: null }), err("bad_request", /нет данных/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "answer_kb_question", undo: { plan_id: 1, published: [] } }), err("bad_request", /нет данных/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "approve_plan", undo: { question_id: 1 } }), err("bad_request", /нет данных/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "approve_plan", undo: { plan_id: 1, published: [1] } }), err("bad_request", /нет данных/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "approve_plan", undo: { plan_id: 99, published: [] } }), err("not_found", /План 99/));
  assert.throws(() => undoSimple(s.deps, { project_id: s.pid, action: "answer_kb_question", undo: { question_id: 99 } }), err("not_found", /Вопрос 99/));
});
