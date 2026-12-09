import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { MergeResult, RoutingSettings } from "@sheberhana/shared";
import type { JudgeRunInput, JudgeRunResult } from "../src/autopilot/judge-run.ts";
import { createAutopilot } from "../src/autopilot/runner.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { nowSecond } from "../src/core/time.ts";
import { listActions, setAutopilot } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setRouting } from "../src/db/routing.ts";
import { insertRun } from "../src/db/runs.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { listAttention } from "../src/overview/attention.ts";

const A = "SPR-1-SERVER-JUDGED";
const B = "SPR-1-SERVER-MERGED";
const ENGINES = { claude: {}, codex: {} };
const NO_RULES: RoutingSettings = { rules: { easy: null, normal: null, hard: null }, escalate_after: 2 };
const NOW = new Date(2026, 11, 9, 12, 0, 0);
const BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const QUESTION = "Какой вариант ответа взять?";
const OPTIONS = ["A", "B"];
const VERDICT: JudgeRunResult = { verdict: { option: 2, reason: "Второй короче.", confidence: 0.9 } };

type Hook = (input: JudgeRunInput) => JudgeRunResult | Promise<JudgeRunResult>;

function setup(opts: { enabled?: boolean; judgeQuestions?: boolean } = {}) {
  const db = openDb(":memory:");
  let minute = 0;
  const boardNow = () => {
    const m = minute++;
    return `2026-12-09 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: boardNow });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-act-judge", check: "" }), "2026-12-09 09:00").id;
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  setAutopilot(db, pid, { enabled: opts.enabled !== false, ...(opts.judgeQuestions !== undefined ? { judge_questions: opts.judgeQuestions } : {}) });
  const calls: JudgeRunInput[] = [];
  const merges: string[] = [];
  let hook: Hook | undefined;
  const mergeQueue = {
    async mergeOne(projectId: number, id: string): Promise<MergeResult> {
      merges.push(id);
      board.markMerged(projectId, id, "abcdef1234567", "main");
      return { id, result: "merged", sha: "abcdef1234567", message: "влита" };
    },
  };
  const ap = createAutopilot({
    db,
    board,
    bus,
    mergeQueue,
    listRunners: () => [],
    engines: ENGINES,
    now: () => NOW,
    runJudge: async (_deps, input) => {
      calls.push(input);
      return hook ? hook(input) : VERDICT;
    },
  });
  const mkRun = (taskId: string, engine: string, model: string) =>
    insertRun(db, { project_id: pid, task_id: taskId, agent: "dev-1", role: "worker", engine, model, started: "2026-12-09 11:50:00" });
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: BODY }));
  /** Вопрос исполнителя: задача взята и на паузе sheber ask — пункт question в «Ждёт меня». */
  const asked = (id = A, question = QUESTION, options = OPTIONS) => {
    mk(id);
    board.take(pid, id, "dev-1");
    board.ask(pid, id, { question, options });
  };
  const closed = async (id: string) => {
    mk(id);
    board.take(pid, id, "dev-2");
    await board.done(pid, id, { review: false, guards: OK });
  };
  const actions = () => listActions(db, pid).reverse();
  const events = (id: string) => getTaskDetail(db, pid, id)!.events;
  const auto = (id: string) => events(id).filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const questionRow = (id = A) =>
    db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
      | { question: string; options: string; details: string }
      | undefined;
  const items = () => listAttention(db, { runners: [], project: pid, now: NOW }).items;
  const setRun = (h: Hook) => {
    hook = h;
  };
  return { db, pid, board, ap, calls, merges, mkRun, asked, closed, actions, events, auto, questionRow, items, setRun };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);

test("решение применяется и пишется в журнал: new, заметка «решил … за владельца», запись judge_answer ok с judge", async () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.deepEqual(s.auto(A), ["решил codex/gpt-6 за владельца: B — Второй короче."]);
  assert.equal(s.questionRow(), undefined);
  assert.ok(!s.items().some((i) => i.task_id === A));
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "judge_answer");
  assert.equal(a!.status, "ok");
  assert.equal(a!.task_id, A);
  assert.equal(a!.undoable, true);
  assert.equal(a!.created, nowSecond(NOW));
  assert.deepEqual(a!.judge, {
    question: QUESTION,
    options: OPTIONS,
    answer: "B",
    option: 2,
    engine: "codex",
    model: "gpt-6",
    reason: "Второй короче.",
    confidence: 0.9,
  });
  assert.equal(s.calls.length, 1);
});

test("низкая уверенность: задача остаётся hold с тем же вопросом, запись failed; повторный проход судью не зовёт", async () => {
  const s = setup();
  s.setRun(() => ({ verdict: { option: 2, reason: "Не уверен.", confidence: 0.4 } }));
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  const before = s.questionRow();
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.deepEqual(s.questionRow(), before);
  assert.deepEqual(s.auto(A), []);
  const [a] = s.actions();
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: уверенность судьи 0\.4 ниже 0\.7$/);
  assert.equal(a!.undoable, false);
  assert.equal(a!.judge, null);
  await s.ap.tick();
  assert.equal(s.calls.length, 1);
  assert.equal(s.actions().length, 1);
});

test("запрещённая тема в ответе судьи: задача остаётся hold, запись failed", async () => {
  const s = setup();
  s.setRun(() => ({ verdict: { answer: "Удалить старые данные и очистить таблицы", reason: "Так чище.", confidence: 0.9 } }));
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(s.questionRow()!.question, QUESTION);
  assert.deepEqual(s.auto(A), []);
  const [a] = s.actions();
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: вопрос про удаление данных/);
});

test("спросивший не судит сам себя: в runJudge приходит другая пара движок/модель и данные вопроса", async () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  const input = s.calls[0]!;
  assert.equal(input.projectId, s.pid);
  assert.equal(input.taskId, A);
  assert.equal(input.question, QUESTION);
  assert.deepEqual(input.options, OPTIONS);
  assert.equal(input.judge.engine, "codex");
  assert.equal(input.judge.model, "gpt-6");

  // другого движка нет — другая модель того же движка, но не модель спросившего
  const s2 = setup();
  setFallback(s2.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }], retries: 1 });
  s2.mkRun(A, "claude", "sonnet");
  s2.asked();
  await s2.ap.tick();
  assert.equal(s2.calls[0]!.judge.engine, "claude");
  assert.equal(s2.calls[0]!.judge.model, "opus");
});

test("undo возвращает паузу с тем же вопросом: hold, пункт question в «Ждёт меня», undone_at; повторный undo — отказ", async () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  const [a] = s.actions();
  const res = await s.ap.undo(a!.id, "owner");
  assert.equal(res.id, a!.id);
  assert.equal(res.undone_by, "owner");
  assert.equal(res.undone_at, nowSecond(NOW));
  assert.equal(res.undoable, false);
  assert.ok(!("undo" in res), "данные отмены наружу не отдаются");
  const t = getTask(s.db, s.pid, A)!;
  assert.equal(t.status, "hold");
  const row = s.questionRow()!;
  assert.equal(row.question, QUESTION);
  assert.deepEqual(JSON.parse(row.options), OPTIONS);
  const it = s.items().find((i) => i.kind === "question" && i.task_id === A);
  assert.ok(it, "пункт question не вернулся в «Ждёт меня»");
  assert.equal(it!.question, QUESTION);
  assert.deepEqual(it!.options, OPTIONS);
  // заметка отмены — перед паузой, последним событием остаётся пауза
  assert.ok(s.auto(A).includes("автопилот: решение судьи отменено владельцем"));
  assert.equal(s.events(A).at(-1)!.kind, "hold");
  await assert.rejects(s.ap.undo(a!.id, "owner"), conflict(/^это решение отменить нельзя$/));
});

test("undo взятой задачи — conflict, запись не помечена отменённой", async () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  const [a] = s.actions();
  s.board.take(s.pid, A, "dev-2");
  await assert.rejects(s.ap.undo(a!.id, "owner"), conflict(/уже в work — отменить решение судьи нельзя/));
  assert.equal(s.actions()[0]!.undone_at, null);
  assert.equal(getTask(s.db, s.pid, A)!.status, "work");
});

test("владелец ответил, пока судья думал: решение не применяется, ответ владельца не перезаписан", async () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  s.setRun(() => {
    s.board.answer(s.pid, A, { option: 1 });
    return VERDICT;
  });
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  const texts = s.events(A).map((e) => e.text);
  assert.ok(texts.includes("владелец: A"));
  assert.ok(!texts.some((t) => t.includes("за владельца")));
  const [a] = s.actions();
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /пауза или вопрос изменились, пока судья думал/);
  assert.equal(a!.judge, null);
});

test("вопрос заменён, пока судья думал: новый вопрос остаётся владельцу без изменений", async () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  s.setRun(() => {
    s.board.resume(s.pid, A);
    s.board.ask(s.pid, A, { question: "Другой вопрос?", options: ["Да", "Нет"] });
    return VERDICT;
  });
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(s.questionRow()!.question, "Другой вопрос?");
  assert.deepEqual(s.auto(A), []);
  const [a] = s.actions();
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /пока судья думал/);
});

test("сбой хода судьи: запись failed с причиной, пауза не тронута", async () => {
  const s = setup();
  s.setRun(() => ({ error: "судья не ответил" }));
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(s.questionRow()!.question, QUESTION);
  const [a] = s.actions();
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: судья не ответил$/);
});

test("свободный ответ судьи без вариантов: применяется текстом, judge без option; модель судьи не задана — ярлык без неё", async () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex" }], retries: 1 });
  s.setRun(() => ({ verdict: { answer: "loadData", reason: "Так принято в коде.", confidence: 0.9 } }));
  s.mkRun(A, "claude", "sonnet");
  s.asked(A, "Как назвать функцию?", []);
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.deepEqual(s.auto(A), ["решил codex за владельца: loadData — Так принято в коде."]);
  const [a] = s.actions();
  assert.equal(a!.status, "ok");
  assert.deepEqual(a!.judge, {
    question: "Как назвать функцию?",
    options: [],
    answer: "loadData",
    engine: "codex",
    reason: "Так принято в коде.",
    confidence: 0.9,
  });
  const res = await s.ap.undo(a!.id, "owner");
  assert.equal(res.undone_by, "owner");
  assert.equal(s.questionRow()!.question, "Как назвать функцию?");
});

test("выключенный автопилот решает вопросы, прочие пункты не трогает (решение владельца 07.12)", async () => {
  const s = setup({ enabled: false });
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.closed(B);
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.deepEqual(s.merges, []);
  assert.equal(getTask(s.db, s.pid, B)!.status, "done");
  assert.deepEqual(s.actions().map((a) => a.action), ["judge_answer"]);
  assert.ok(s.items().some((i) => i.kind === "unmerged" && i.task_id === B));
});

test("выключенный автопилот с выключенным «решать вопросы»: ничего не делает", async () => {
  const s = setup({ enabled: false, judgeQuestions: false });
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.closed(B);
  const before = JSON.stringify(s.db.prepare("SELECT * FROM tasks ORDER BY rowid").all());
  await s.ap.tick();
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.actions(), []);
  assert.deepEqual(s.merges, []);
  assert.equal(JSON.stringify(s.db.prepare("SELECT * FROM tasks ORDER BY rowid").all()), before);
});

test("проект без строки настройки: «решать вопросы» включено по умолчанию — вопрос решается", async () => {
  const s = setup();
  s.db.prepare("DELETE FROM project_autopilot WHERE project_id = ?").run(s.pid);
  s.mkRun(A, "claude", "sonnet");
  s.asked();
  await s.ap.tick();
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.equal(s.actions()[0]!.action, "judge_answer");
  assert.equal(s.actions()[0]!.status, "ok");
});
