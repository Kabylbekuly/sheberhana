import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { MergeResult } from "@sheberhana/shared";
import type { JudgeRunDeps, JudgeRunInput, JudgeRunResult } from "../src/autopilot/judge-run.ts";
import { createAutopilot } from "../src/autopilot/runner.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { nowSecond } from "../src/core/time.ts";
import { claimAction, getAutopilot, listActions, setAutopilot } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { getQuestion, insertQuestion } from "../src/db/kb.ts";
import { createMcpKey, createMcpRequest } from "../src/db/mcp-keys.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertRun } from "../src/db/runs.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { listAttention } from "../src/overview/attention.ts";

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const ENGINES = { claude: {}, codex: {}, agy: {} };
const NOW = new Date(2026, 11, 2, 12, 0, 0);
const TABLES = ["tasks", "task_events", "plans", "kb_questions", "autopilot_actions", "project_autopilot", "mcp_requests"];
const A = "SPR-1-SERVER-A";
const B = "SPR-1-SERVER-B";
const C = "SPR-1-SERVER-C";

type MergeHook = (id: string) => MergeResult | Promise<MergeResult>;

function setup(opts: { enabled?: boolean; hourly_max?: number; runJudge?: (deps: JudgeRunDeps, input: JudgeRunInput) => Promise<JudgeRunResult> } = {}) {
  const db = openDb(":memory:");
  let minute = 0;
  const boardNow = () => {
    const m = minute++;
    return `2026-12-02 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: boardNow });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-runner", check: "" }), "2026-12-02 09:00").id;
  if (opts.enabled !== false) setAutopilot(db, pid, { enabled: true, ...(opts.hourly_max ? { hourly_max: opts.hourly_max } : {}) });
  const merges: string[] = [];
  let hook: MergeHook | undefined;
  const mergeQueue = {
    async mergeOne(projectId: number, id: string): Promise<MergeResult> {
      merges.push(id);
      const res = hook ? await hook(id) : { id, result: "merged" as const, sha: "abcdef1234567", message: "влита" };
      if (res.result === "merged") board.markMerged(projectId, id, res.sha ?? "abc", "main");
      return res;
    },
  };
  const ap = createAutopilot({ db, board, bus, mergeQueue, listRunners: () => [], engines: ENGINES, now: () => NOW, ...(opts.runJudge ? { runJudge: opts.runJudge } : {}) });
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: DONE_BODY, ...extra }));
  const closed = async (id: string) => {
    mk(id);
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { review: false, guards: OK });
  };
  const dump = () => TABLES.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  const items = () => listAttention(db, { runners: [], project: pid }).items;
  const actions = () => listActions(db, pid).reverse();
  const auto = (id: string) => getTaskDetail(db, pid, id)!.events.filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const setHook = (h: MergeHook) => {
    hook = h;
  };
  return { db, pid, board, ap, mk, closed, dump, items, actions, auto, merges, setHook };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);

test("выключенный автопилот: tick не меняет ни одной строки базы и ничего не вливает", async () => {
  const s = setup({ enabled: false });
  // строка настройки есть, но enabled = 0 — и второй проект без строки вовсе
  setAutopilot(s.db, s.pid, { enabled: false, hourly_max: 5 });
  insertProject(s.db, CreateProjectSchema.parse({ name: "other", path: "/tmp/demo-runner-2", check: "" }), "2026-12-02 09:00");
  await s.closed(A);
  insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id: null, text: "Что? (lead: да, задача не ждёт)", asked_by: "lead", created: "2026-12-02 10:30:00" });
  assert.deepEqual(new Set(s.items().map((i) => i.kind)), new Set(["unmerged", "kb_question"]));
  const before = s.dump();
  await s.ap.tick();
  assert.deepEqual(s.dump(), before);
  assert.deepEqual(s.merges, []);
});

test("unmerged с пройденной проверкой вливается, пункт уходит из «Ждёт меня», журнал ok, заметка одна", async () => {
  const s = setup();
  await s.closed(A);
  assert.ok(s.items().some((i) => i.kind === "unmerged" && i.task_id === A));
  await s.ap.tick();
  assert.deepEqual(s.merges, [A]);
  assert.ok(!s.items().some((i) => i.task_id === A));
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "merge");
  assert.equal(a!.status, "ok");
  assert.equal(a!.task_id, A);
  assert.equal(a!.created, nowSecond(NOW));
  assert.equal(a!.text, "автопилот: влита (abcdef1) — проверка и линзы прошли");
  assert.equal(a!.undoable, false);
  // заметку пишет act-функция, runner не дублирует
  assert.deepEqual(s.auto(A), [a!.text]);
});

test("повторный tick на том же состоянии не делает второго действия, и два tick подряд — тоже", async () => {
  // слияние не прошло, задача не меняется: пункт остаётся в том же состоянии (тот же item_key)
  const s = setup();
  await s.closed(A);
  s.setHook((id) => ({ id, result: "bounced", message: "конфликт" }));
  const key = () => s.items().find((i) => i.task_id === A)!.time;
  const before = key();
  await Promise.all([s.ap.tick(), s.ap.tick()]);
  await s.ap.tick();
  assert.equal(key(), before);
  assert.deepEqual(s.merges, [A]);
  assert.equal(s.actions().length, 1);
});

test("hourly_max = 2 и три пункта: два действия, третий не тронут, автопилот выключен с причиной", async () => {
  const s = setup({ hourly_max: 2 });
  for (const id of [A, B, C]) await s.closed(id);
  await s.ap.tick();
  assert.equal(s.merges.length, 2);
  assert.equal(s.actions().length, 2);
  const st = getAutopilot(s.db, s.pid);
  assert.equal(st.enabled, false);
  assert.match(st.disabled_reason, /^за час сделано 2 действий автопилота \(предел 2\)/);
  const left = [A, B, C].filter((id) => !s.merges.includes(id));
  assert.equal(left.length, 1);
  assert.equal(getTask(s.db, s.pid, left[0]!)!.status, "done");
  // выключенный автопилот следующим проходом ничего не делает
  await s.ap.tick();
  assert.equal(s.merges.length, 2);
});

test("предел считает действия только за последний час: старше часа не в счёт, 59 минут назад — в счёт", async () => {
  const s = setup({ hourly_max: 2 });
  const at = (min: number) => nowSecond(new Date(NOW.getTime() - min * 60_000));
  claimAction(s.db, { project_id: s.pid, item_kind: "unmerged", action: "merge", item_key: "old", created: at(61) });
  claimAction(s.db, { project_id: s.pid, item_kind: "unmerged", action: "merge", item_key: "recent", created: at(59) });
  for (const id of [A, B, C]) await s.closed(id);
  await s.ap.tick();
  assert.equal(s.merges.length, 1);
  assert.match(getAutopilot(s.db, s.pid).disabled_reason, /за час сделано 2 /);
});

test("сбой действия: запись failed с ошибкой, пункт остаётся владельцу, остальные обработаны", async () => {
  const s = setup();
  for (const id of [A, B, C]) await s.closed(id);
  s.setHook((id) => (id === B ? { id, result: "bounced", message: "конфликт слияния" } : { id, result: "merged", sha: "1234567890", message: "ok" }));
  await s.ap.tick();
  assert.deepEqual([...s.merges].sort(), [A, B, C]);
  const byTask = new Map(s.actions().map((a) => [a.task_id, a]));
  assert.equal(byTask.get(A)!.status, "ok");
  assert.equal(byTask.get(C)!.status, "ok");
  const failed = byTask.get(B)!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "конфликт слияния");
  assert.equal(failed.text, "автопилот: не удалось — проверка и линзы прошли");
  assert.equal(failed.undoable, false);
  assert.ok(s.items().some((i) => i.kind === "unmerged" && i.task_id === B));
  assert.deepEqual(s.auto(B), []);
  assert.equal(getAutopilot(s.db, s.pid).enabled, true);
});

test("question при выключенном «решать вопросы» и mcp_request не тронуты, при этом соседний пункт обработан", async () => {
  const s = setup();
  setAutopilot(s.db, s.pid, { judge_questions: false });
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  s.board.ask(s.pid, A, { question: "какой формат?", options: ["ISO", "локальный"] });
  const key = createMcpKey(s.db, { name: "внешний", level: "write", mode: "ask" });
  createMcpRequest(s.db, { key, tool: "create_task", args: { project_id: s.pid, title: "x" } });
  await s.closed(B);
  const kinds = () => s.items().map((i) => i.kind).sort();
  assert.deepEqual(kinds(), ["mcp_request", "question", "unmerged"]);
  const taskBefore = JSON.stringify(getTask(s.db, s.pid, A));
  const mcpBefore = JSON.stringify(s.db.prepare("SELECT * FROM mcp_requests").all());
  await s.ap.tick();
  assert.deepEqual(s.merges, [B]);
  assert.deepEqual(kinds(), ["mcp_request", "question"]);
  assert.equal(JSON.stringify(getTask(s.db, s.pid, A)), taskBefore);
  assert.equal(JSON.stringify(s.db.prepare("SELECT * FROM mcp_requests").all()), mcpBefore);
  assert.deepEqual(s.actions().map((a) => a.task_id), [B]);
});

test("question при включённом «решать вопросы»: судья отвечает за владельца, запись judge_answer ok с judge, undo возвращает паузу", async () => {
  const calls: JudgeRunInput[] = [];
  const s = setup({
    runJudge: async (_deps, input) => {
      calls.push(input);
      return { verdict: { option: 2, reason: "Второй вариант точнее.", confidence: 0.85 } };
    },
  });
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  insertRun(s.db, { project_id: s.pid, task_id: A, agent: "dev-1", role: "worker", engine: "claude", model: "sonnet", started: "2026-12-02 11:50:00" });
  s.board.ask(s.pid, A, { question: "какой формат?", options: ["ISO", "локальный"] });
  assert.ok(s.items().some((i) => i.kind === "question" && i.task_id === A));
  await s.ap.tick();
  // judge_answer исполняется через actJudge (судья вызван с данными вопроса), а не падает «не простое действие»
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.taskId, A);
  assert.equal(calls[0]!.question, "какой формат?");
  assert.deepEqual(calls[0]!.options, ["ISO", "локальный"]);
  assert.equal(calls[0]!.judge.engine, "codex");
  assert.equal(calls[0]!.judge.model, "gpt-6");
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok(!s.items().some((i) => i.kind === "question" && i.task_id === A));
  assert.deepEqual(s.auto(A), ["решил codex/gpt-6 за владельца: локальный — Второй вариант точнее."]);
  const [a, ...rest] = s.actions();
  assert.equal(rest.length, 0);
  assert.equal(a!.action, "judge_answer");
  assert.equal(a!.status, "ok");
  assert.equal(a!.undoable, true);
  assert.deepEqual(a!.judge, {
    question: "какой формат?",
    options: ["ISO", "локальный"],
    answer: "локальный",
    option: 2,
    engine: "codex",
    model: "gpt-6",
    reason: "Второй вариант точнее.",
    confidence: 0.85,
  });

  const undone = await s.ap.undo(a!.id, "owner");
  assert.equal(undone.undone_by, "owner");
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.ok(s.items().some((i) => i.kind === "question" && i.task_id === A));
});

test("владелец выключил автопилот посреди прохода — следующие пункты не трогаются", async () => {
  const s = setup();
  for (const id of [A, B]) await s.closed(id);
  s.setHook((id) => {
    setAutopilot(s.db, s.pid, { enabled: false });
    return { id, result: "merged", sha: "abc", message: "ok" };
  });
  await s.ap.tick();
  assert.equal(s.merges.length, 1);
  assert.equal(s.actions().length, 1);
  assert.equal(getAutopilot(s.db, s.pid).disabled_reason, "");
});

test("tick во время прохода ставит «ещё раз»: новый пункт обработан тем же вызовом", async () => {
  const s = setup();
  await s.closed(A);
  let second: Promise<void> | undefined;
  s.setHook(async (id) => {
    if (id === A) {
      await s.closed(B);
      second = s.ap.tick();
    }
    return { id, result: "merged", sha: "abc", message: "ok" };
  });
  await s.ap.tick();
  assert.deepEqual(s.merges, [A, B]);
  assert.ok(second);
  await second;
  await s.ap.idle();
  assert.deepEqual(s.merges, [A, B]);
});

test("idle ждёт конца прохода; после dispose tick ничего не делает", async () => {
  const s = setup();
  await s.closed(A);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  s.setHook(async (id) => {
    await gate;
    return { id, result: "merged", sha: "abc", message: "ok" };
  });
  void s.ap.tick();
  let idle = false;
  const waiting = s.ap.idle().then(() => (idle = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(idle, false);
  release();
  await waiting;
  assert.deepEqual(s.merges, [A]);

  await s.closed(B);
  s.ap.dispose();
  await s.ap.tick();
  assert.deepEqual(s.merges, [A]);
  assert.equal(s.actions().length, 1);
});

test("сбой чтения списка проектов: tick и idle не бросают, ошибка в журнале, следующий проход работает", async (t) => {
  const s = setup();
  await s.closed(A);
  const errors = t.mock.method(console, "error", () => {});
  s.db.exec("ALTER TABLE project_autopilot RENAME TO project_autopilot_off");
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  s.setHook(async (id) => {
    await gate;
    return { id, result: "merged", sha: "abc", message: "ok" };
  });
  await s.ap.tick();
  await s.ap.idle();
  assert.deepEqual(s.merges, []);
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /^автопилот: список проектов: .*project_autopilot/);
  // флаг «выполняется» снят: после починки таблицы проход идёт как обычно, idle ждёт его
  s.db.exec("ALTER TABLE project_autopilot_off RENAME TO project_autopilot");
  void s.ap.tick();
  let idle = false;
  const waiting = s.ap.idle().then(() => (idle = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(idle, false);
  release();
  await waiting;
  assert.deepEqual(s.merges, [A]);
});

test("undo ответа на вопрос базы: вопрос снова открыт, запись отменена; повторная отмена — отказ", async () => {
  const s = setup();
  // выбор техлида принимается только в вопросе плана
  const plan = insertPlan(s.db, { project_id: s.pid, goal: "база", kind: "tasks", engine: "claude", max_turns: 50, created: "2026-12-02 10:00:00" });
  const q = insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id: plan.id, text: "Какая база? (lead: SQLite, задача не ждёт)", asked_by: "lead", created: "2026-12-02 10:30:00" });
  await s.ap.tick();
  assert.equal(getQuestion(s.db, q.id)!.answered_by, AUTOPILOT_WHO);
  const [a] = s.actions();
  assert.equal(a!.action, "answer_kb_question");
  assert.equal(a!.undoable, true);
  const res = await s.ap.undo(a!.id, "owner");
  assert.equal(getQuestion(s.db, q.id)!.status, "open");
  assert.equal(res.id, a!.id);
  assert.equal(res.undone_by, "owner");
  assert.equal(res.undone_at, nowSecond(NOW));
  assert.equal(res.undoable, false);
  assert.ok(!("undo" in res), "данные отмены наружу не отдаются");
  await assert.rejects(s.ap.undo(a!.id, "owner"), conflict(/^это решение отменить нельзя$/));
  await assert.rejects(s.ap.undo(9999, "owner"), conflict(/^это решение отменить нельзя$/));
});

test("undo влития — отказ, запись не помечена отменённой", async () => {
  const s = setup();
  await s.closed(A);
  await s.ap.tick();
  const [a] = s.actions();
  await assert.rejects(s.ap.undo(a!.id, "owner"), conflict(/^это решение отменить нельзя$/));
  assert.equal(s.actions()[0]!.undone_at, null);
});

test("действие повтора (switch_to_claude) идёт через actRetry, undo — через undoRetry", async () => {
  const s = setup();
  s.mk(A, { engine: "codex" });
  s.board.take(s.pid, A, "dev-1");
  s.board.note(s.pid, A, "sheber", "повтор невозможен: других движков нет (запасная цепочка исчерпана)");
  s.board.hold(s.pid, A, "dev-1 завершился, не закрыв задачу", "auto");
  assert.ok(s.items().some((i) => i.kind === "stalled" && i.task_id === A));
  await s.ap.tick();
  const t = getTask(s.db, s.pid, A)!;
  assert.equal(t.status, "new");
  assert.equal(t.engine, "claude");
  const [a] = s.actions();
  assert.equal(a!.action, "switch_to_claude");
  assert.equal(a!.status, "ok");
  assert.deepEqual(s.auto(A), [a!.text]);

  const res = await s.ap.undo(a!.id, "owner");
  assert.equal(res.undone_by, "owner");
  const back = getTask(s.db, s.pid, A)!;
  assert.equal(back.status, "hold");
  assert.equal(back.engine, "codex");
  assert.equal(back.hold_reason, "dev-1 завершился, не закрыв задачу");
});
