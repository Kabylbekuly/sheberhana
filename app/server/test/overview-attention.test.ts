import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree } from "../src/git/worktree.ts";
import { AttentionListSchema, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AttentionItem, Runner } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { insertPlan, updatePlan } from "../src/db/plans.ts";
import type { PlanStatus } from "@sheberhana/shared";
import { insertRunnerExit } from "../src/db/runner-exits.ts";
import { insertRun } from "../src/db/runs.ts";
import { nowSecond } from "../src/core/time.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { listAttention, waitingByProject } from "../src/overview/attention.ts";
import { changedFilesSettled, forgetChangedFiles } from "../src/overview/changed-files.ts";
import { insertOrchestra, insertOrchestraMessage, updateOrchestra, updateOrchestraBuild } from "../src/db/orchestra.ts";
import { archiveIdea, unarchiveIdea } from "../src/db/ideas.ts";
import { ROLE_FAILED_TEXT, WAIT_OWNER_TEXT } from "../src/orchestra/rounds.ts";

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const FAIL: DoneGuards = { isClean: async () => true, check: async () => ({ ok: false, skipped: false, output: "упало" }) };

function setup() {
  const db = openDb(":memory:");
  let minute = 0;
  // Часы доски: каждая запись — на минуту позже, чтобы порядок «новые сначала» был проверяем.
  const now = () => {
    const m = minute++;
    return `2026-11-25 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const board = createBoard({ db, bus: new EventBus(), now });
  const project = (name: string, autoMerge = false) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "npm test", auto_merge: autoMerge }), "2026-11-25 09:00").id;
  const mk = (pid: number, id: string) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: DONE_BODY, strict_tests: true }));
  const work = (pid: number, id: string, agent = "dev-1") => {
    mk(pid, id);
    return board.take(pid, id, agent);
  };
  const closed = async (pid: number, id: string, review = false) => {
    work(pid, id);
    await board.done(pid, id, { review, guards: OK });
  };
  return { db, board, project, mk, work, closed };
}

function runner(project_id: number, name: string, alive = true): Runner {
  return { project_id, name, task_id: null, alive, idle: true };
}

function find(items: AttentionItem[], taskId: string): AttentionItem | undefined {
  return items.find((i) => i.task_id === taskId);
}

test("пауза агента — вопрос, пауза владельца — hold, сбой исполнителя — stalled", () => {
  const { db, board, project, work } = setup();
  const pid = project("alpha");
  work(pid, "SPR-1-A-Q", "dev-1");
  board.note(pid, "SPR-1-A-Q", "dev-1", "что-то делаю");
  board.hold(pid, "SPR-1-A-Q", "какой формат даты нужен?", "agent");
  board.note(pid, "SPR-1-A-Q", "dev-1", "жду ответа"); // заметка после паузы не мешает
  work(pid, "SPR-1-A-O");
  board.hold(pid, "SPR-1-A-O", "подожди релиза", "owner");
  work(pid, "SPR-1-A-T");
  board.hold(pid, "SPR-1-A-T", "dev-1 завершился, не закрыв задачу", "auto");

  const { items } = listAttention(db, { runners: [] });
  const q = find(items, "SPR-1-A-Q")!;
  assert.equal(q.kind, "question");
  assert.equal(q.text, "какой формат даты нужен?");
  assert.equal(q.who, "dev-1");
  assert.equal(q.project_name, "alpha");
  assert.equal(q.title, "Задача SPR-1-A-Q");
  assert.match(q.time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(find(items, "SPR-1-A-O")!.kind, "hold");
  assert.equal(find(items, "SPR-1-A-O")!.text, "подожди релиза");
  // Старая пауза без sheber ask: вопрос угадан по «?», варианты вычислены сервером.
  assert.equal(q.question, "какой формат даты нужен?");
  assert.equal(q.details, "какой формат даты нужен?");
  assert.deepEqual(q.options, ["Да", "Нет", "Реши сам, как лучше"]);
  assert.equal(q.blocks, 0);
  const t = find(items, "SPR-1-A-T")!;
  assert.equal(t.kind, "stalled");
  assert.equal(t.text, "dev-1 завершился, не закрыв задачу");
  assert.equal(t.question, null);
  // запусков не было, рабочей копии нет — без падения
  assert.equal(t.engine, null);
  assert.equal(t.changed_files, null);
  // сбой — в конце списка
  assert.equal(items.at(-1)!.task_id, "SPR-1-A-T");
});

test("отказ проверяющего сверх лимита — техническая пауза hold", async () => {
  const { db, board, project, closed } = setup();
  const pid = project("alpha");
  await closed(pid, "SPR-1-A-R", true);
  board.reviewTake(pid, "rev-1", { id: "SPR-1-A-R" });
  board.reject(pid, "SPR-1-A-R", "rev-1", "не то", 1);
  const item = find(listAttention(db, { runners: [] }).items, "SPR-1-A-R")!;
  assert.equal(item.kind, "hold");
  assert.match(item.text, /проверка вернула 1 раз/);
  assert.equal(item.who, "sheber");
});

test("возврат из слияния — bounced без префикса, пока не взяли снова", async () => {
  const { db, board, project, closed } = setup();
  const pid = project("alpha");
  await closed(pid, "SPR-1-A-B");
  board.bounce(pid, "SPR-1-A-B", "конфликт в src/a.ts", "main");
  board.note(pid, "SPR-1-A-B", "lead", "посмотрю позже");
  let item = find(listAttention(db, { runners: [] }).items, "SPR-1-A-B")!;
  assert.equal(item.kind, "bounced");
  assert.ok(item.text.startsWith("конфликт в src/a.ts. Задача возвращена в new"));
  board.take(pid, "SPR-1-A-B", "dev-2");
  item = find(listAttention(db, { runners: [] }).items, "SPR-1-A-B")!;
  assert.equal(item, undefined);
  // обычная новая задача не попадает
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-N", title: "Новая", scope: ["x.ts"] }));
  assert.equal(find(listAttention(db, { runners: [] }).items, "SPR-1-A-N"), undefined);
});

test("упавшая проверка — check_failed, только если исполнитель не жив", async () => {
  const { db, board, project, work } = setup();
  const pid = project("alpha");
  work(pid, "SPR-1-A-C", "dev-3");
  await assert.rejects(board.done(pid, "SPR-1-A-C", { review: false, guards: FAIL }));
  const item = find(listAttention(db, { runners: [] }).items, "SPR-1-A-C")!;
  assert.equal(item.kind, "check_failed");
  assert.equal(item.who, "dev-3");
  assert.equal(find(listAttention(db, { runners: [runner(pid, "dev-3")] }).items, "SPR-1-A-C"), undefined);
  // мёртвый исполнитель или живой в другом проекте — не в счёт
  assert.ok(find(listAttention(db, { runners: [runner(pid, "dev-3", false)] }).items, "SPR-1-A-C"));
  assert.ok(find(listAttention(db, { runners: [runner(pid + 1, "dev-3")] }).items, "SPR-1-A-C"));
  // задача в работе без отказа проверки не попадает
  work(pid, "SPR-1-A-W");
  assert.equal(find(listAttention(db, { runners: [] }).items, "SPR-1-A-W"), undefined);
});

test("не влитая — только при auto_merge 0; влитая не попадает", async () => {
  const { db, board, project, closed } = setup();
  const manual = project("manual");
  const auto = project("auto", true);
  await closed(manual, "SPR-1-A-U");
  await closed(manual, "SPR-1-A-M");
  board.markMerged(manual, "SPR-1-A-M", "abc123", "main");
  await closed(auto, "SPR-1-A-X");
  const { items } = listAttention(db, { runners: [] });
  const u = find(items, "SPR-1-A-U")!;
  assert.equal(u.kind, "unmerged");
  assert.equal(u.who, "dev-1");
  assert.equal(find(items, "SPR-1-A-M"), undefined);
  assert.equal(find(items, "SPR-1-A-X"), undefined);
});

test("review без проверяющего — review_waiting, с проверяющим — нет", async () => {
  const { db, board, project, closed } = setup();
  const pid = project("alpha");
  await closed(pid, "SPR-1-A-V", true);
  assert.equal(find(listAttention(db, { runners: [] }).items, "SPR-1-A-V")!.kind, "review_waiting");
  board.reviewTake(pid, "rev-1", { id: "SPR-1-A-V" });
  assert.equal(find(listAttention(db, { runners: [] }).items, "SPR-1-A-V"), undefined);
});

test("остановка по потолку — по последнему выходу, пропадает при живом исполнителе", () => {
  const { db, project } = setup();
  const pid = project("alpha");
  insertRunnerExit(db, { project_id: pid, name: "dev-1", time: "2026-11-25 10:00:05", reason: "потолок расхода: $5" });
  insertRunnerExit(db, { project_id: pid, name: "dev-2", time: "2026-11-25 10:00:06", reason: "потолок агента: 100000 токенов" });
  insertRunnerExit(db, { project_id: pid, name: "dev-2", time: "2026-11-25 10:01:00", reason: "остановлен" });
  let items = listAttention(db, { runners: [] }).items.filter((i) => i.kind === "budget_stop");
  assert.deepEqual(items, [
    {
      kind: "budget_stop",
      project_id: pid,
      project_name: "alpha",
      task_id: null,
      title: null,
      text: "потолок расхода: $5",
      time: "2026-11-25 10:00:05",
      who: "dev-1",
    },
  ]);
  items = listAttention(db, { runners: [runner(pid, "dev-1")] }).items.filter((i) => i.kind === "budget_stop");
  assert.deepEqual(items, []);
});

test("автоматизация, выключенная петлёй, — свой вид automation_off, а не budget_stop", () => {
  const { db, project } = setup();
  const pid = project("alpha");
  insertRunnerExit(db, { project_id: pid, name: "automation:7", time: "2026-11-25 10:00:05", kind: "budget", reason: "автоматизация №7 выключена: 20 срабатываний за час" });
  const items = listAttention(db, { runners: [] }).items;
  assert.deepEqual(items.filter((i) => i.kind === "budget_stop"), []);
  assert.deepEqual(items.filter((i) => i.kind === "automation_off"), [
    {
      kind: "automation_off",
      project_id: pid,
      project_name: "alpha",
      task_id: null,
      title: null,
      text: "автоматизация №7 выключена: 20 срабатываний за час",
      time: "2026-11-25 10:00:05",
      who: "automation:7",
    },
  ]);
});

test("отключённый проект не попадает, фильтр project, waitingByProject", async () => {
  const { db, board, project, work, closed } = setup();
  const a = project("alpha");
  const b = project("beta");
  const c = project("gone");
  work(a, "SPR-1-A-H");
  board.hold(a, "SPR-1-A-H", "вопрос", "agent");
  await closed(b, "SPR-1-B-U");
  await closed(b, "SPR-1-B-V", true);
  work(c, "SPR-1-C-H");
  board.hold(c, "SPR-1-C-H", "вопрос", "agent");
  insertRunnerExit(db, { project_id: c, name: "dev-9", time: "2026-11-25 10:00:00", reason: "потолок расхода: $1" });
  updateProject(db, c, { archived: true });

  const all = listAttention(db, { runners: [] });
  assert.deepEqual(new Set(all.items.map((i) => i.project_id)), new Set([a, b]));
  assert.deepEqual(waitingByProject(all), new Map([[a, 1], [b, 2]]));
  const onlyB = listAttention(db, { runners: [], project: b });
  assert.deepEqual(onlyB.items.map((i) => i.task_id).sort(), ["SPR-1-B-U", "SPR-1-B-V"]);
  assert.deepEqual(listAttention(db, { runners: [], project: c }).items, []);
});

test("фильтр project доходит до run_silent: свой проект — пункт, чужой — нет", () => {
  const { db, project, work } = setup();
  const a = project("alpha");
  const b = project("beta");
  const now = new Date(2026, 11, 1, 12, 30, 0);
  const old = nowSecond(new Date(now.getTime() - 30 * 60_000));
  work(a, "SPR-1-A-S", "auto-1");
  work(b, "SPR-1-B-S", "auto-1");
  const runA = insertRun(db, { project_id: a, task_id: "SPR-1-A-S", agent: "auto-1", role: "worker", engine: "claude", started: old });
  const runB = insertRun(db, { project_id: b, task_id: "SPR-1-B-S", agent: "auto-1", role: "worker", engine: "codex", started: old });
  const runners = [runner(a, "auto-1"), runner(b, "auto-1")];
  const silent = (items: AttentionItem[]) => items.filter((i) => i.kind === "run_silent").map((i) => i.run_id);

  assert.deepEqual(silent(listAttention(db, { runners, now }).items).sort(), [runA.id, runB.id].sort());
  assert.deepEqual(silent(listAttention(db, { runners, project: a, now }).items), [runA.id]);
  assert.deepEqual(silent(listAttention(db, { runners, project: b, now }).items), [runB.id]);
});

test("порядок: по важности вида, внутри — новые сначала; ответ проходит схему", async () => {
  const { db, board, project, work, closed } = setup();
  const pid = project("alpha");
  await closed(pid, "SPR-1-A-V1", true); // review_waiting
  await closed(pid, "SPR-1-A-U1"); // unmerged
  work(pid, "SPR-1-A-H1");
  board.hold(pid, "SPR-1-A-H1", "стоп", "owner"); // hold
  work(pid, "SPR-1-A-Q1");
  board.hold(pid, "SPR-1-A-Q1", "старый вопрос", "agent");
  work(pid, "SPR-1-A-C1");
  await assert.rejects(board.done(pid, "SPR-1-A-C1", { review: false, guards: FAIL })); // check_failed
  await closed(pid, "SPR-1-A-B1");
  board.bounce(pid, "SPR-1-A-B1", "конфликт", "main"); // bounced
  work(pid, "SPR-1-A-Q2");
  board.hold(pid, "SPR-1-A-Q2", "новый вопрос", "agent");
  insertRunnerExit(db, { project_id: pid, name: "dev-7", time: "2026-11-25 10:00:00", reason: "потолок расхода: $2" });

  const list = listAttention(db, { runners: [] });
  assert.doesNotThrow(() => AttentionListSchema.parse(list));
  assert.deepEqual(
    list.items.map((i) => `${i.kind}:${i.task_id ?? i.who}`),
    [
      "question:SPR-1-A-Q2",
      "question:SPR-1-A-Q1",
      "bounced:SPR-1-A-B1",
      "check_failed:SPR-1-A-C1",
      "hold:SPR-1-A-H1",
      "budget_stop:dev-7",
      "unmerged:SPR-1-A-U1",
      "review_waiting:SPR-1-A-V1",
    ],
  );
  // на задачу — не больше одного пункта
  const ids = list.items.filter((i) => i.task_id).map((i) => i.task_id);
  assert.equal(new Set(ids).size, ids.length);
});

test("планы: ready и failed дают пункты, остальные статусы — нет; фильтр, отключённый проект, waitingByProject", async () => {
  const { db, board, project, work, mk } = setup();
  const a = project("alpha");
  const b = project("beta");
  const gone = project("gone");
  const mkPlan = (pid: number, goal: string, status: PlanStatus, error?: string) => {
    const p = insertPlan(db, { project_id: pid, goal, engine: "claude", max_turns: 10, created: "2026-11-25 11:00:00" });
    return updatePlan(db, p.id, { status, ...(error === undefined ? {} : { error }), updated: "2026-11-25 11:05:07" });
  };
  const long = "ц".repeat(150);
  const ready = mkPlan(a, long, "ready");
  mk(a, "SPR-1-A-P1");
  db.prepare("UPDATE tasks SET plan_id = ? WHERE project_id = ? AND id = ?").run(ready.id, a, "SPR-1-A-P1");
  const failed = mkPlan(b, "цель б", "failed", "lead упал");
  const failedNoErr = mkPlan(b, "цель в", "failed");
  for (const s of ["approved", "discarded", "stopped", "running"] as const) mkPlan(a, `план ${s}`, s); // running — один на проект, поэтому последним
  const hidden = mkPlan(gone, "скрытый", "ready");
  updateProject(db, gone, { archived: true });
  assert.ok(hidden.id > 0);

  const all = listAttention(db, { runners: [] });
  const plans = all.items.filter((i) => i.plan_id !== undefined);
  assert.equal(plans.length, 3);
  const r = plans.find((i) => i.plan_id === ready.id)!;
  assert.deepEqual(r, {
    kind: "plan_ready",
    project_id: a,
    project_name: "alpha",
    task_id: null,
    title: null,
    text: `план №${ready.id} ждёт утверждения: ${"ц".repeat(120)} (задач: 1)`,
    time: "2026-11-25 11:05:07",
    who: "lead",
    plan_id: ready.id,
  });
  assert.equal(plans.find((i) => i.plan_id === failed.id)!.kind, "plan_failed");
  assert.equal(plans.find((i) => i.plan_id === failed.id)!.text, "планирование не удалось: lead упал");
  assert.equal(plans.find((i) => i.plan_id === failedNoErr.id)!.text, "планирование не удалось: цель в");
  assert.deepEqual(waitingByProject(all), new Map([[a, 1], [b, 2]]));
  assert.deepEqual(listAttention(db, { runners: [], project: a }).items.map((i) => i.plan_id), [ready.id]);
  assert.deepEqual(listAttention(db, { runners: [], project: gone }).items, []);
  assert.doesNotThrow(() => AttentionListSchema.parse(all));

  // место в порядке важности: plan_ready сразу после question, plan_failed сразу после check_failed
  work(a, "SPR-1-A-Q");
  board.hold(a, "SPR-1-A-Q", "вопрос", "agent");
  work(a, "SPR-1-A-C", "dev-3");
  await assert.rejects(board.done(a, "SPR-1-A-C", { review: false, guards: FAIL }));
  work(a, "SPR-1-A-H");
  board.hold(a, "SPR-1-A-H", "стоп", "owner");
  const kinds = listAttention(db, { runners: [], project: a }).items.map((i) => i.kind);
  assert.deepEqual(kinds, ["question", "plan_ready", "check_failed", "hold"]);
});

test("вопросы базы знаний: открытый даёт пункт после plan_ready; отвеченный, отключённый проект и чужой фильтр — нет", () => {
  const { db, board, project, work } = setup();
  const a = project("alpha");
  const b = project("beta");
  const gone = project("gone");
  const ask = (pid: number, text: string, status: string, planId: number | null = null) =>
    Number(
      db
        .prepare("INSERT INTO kb_questions (project_id, plan_id, text, asked_by, status, created) VALUES (?, ?, ?, 'lead', ?, '2026-11-25 12:00:00')")
        .run(pid, planId, text, status).lastInsertRowid,
    );
  const open = ask(a, "ц".repeat(150), "open");
  ask(a, "отвеченный", "answered");
  const other = ask(b, "вопрос бета", "open");
  ask(gone, "вопрос отключённого", "open");
  updateProject(db, gone, { archived: true });

  const all = listAttention(db, { runners: [] });
  const items = all.items.filter((i) => i.kind === "kb_question");
  assert.equal(items.length, 2);
  assert.deepEqual(items.find((i) => i.question_id === open), {
    kind: "kb_question",
    project_id: a,
    project_name: "alpha",
    task_id: null,
    title: null,
    text: "ц".repeat(120),
    time: "2026-11-25 12:00:00",
    who: "lead",
    question_id: open,
  });
  assert.deepEqual(listAttention(db, { runners: [], project: a }).items.map((i) => i.question_id), [open]);
  assert.deepEqual(listAttention(db, { runners: [], project: b }).items.map((i) => i.question_id), [other]);
  assert.deepEqual(waitingByProject(all), new Map([[a, 1], [b, 1]]));

  work(a, "SPR-1-A-Q");
  board.hold(a, "SPR-1-A-Q", "вопрос", "agent");
  const kinds = listAttention(db, { runners: [], project: a }).items.map((i) => i.kind);
  assert.deepEqual(kinds, ["question", "kb_question"]);
});

test("лимит движка: пункт после hold и перед budget_stop; прошедший отказ, отключённый проект и чужой фильтр — без пункта", () => {
  const { db, board, project, work } = setup();
  const a = project("alpha");
  const b = project("beta");
  work(a, "SPR-1-A-H");
  board.hold(a, "SPR-1-A-H", "стоп", "owner");
  insertRunnerExit(db, { project_id: a, name: "dev-7", time: "2026-11-25 10:00:00", reason: "потолок расхода: $2" });
  const hit = {
    engine: "claude",
    text: "limit reached",
    time: "2026-11-25 12:30:15",
    until: "2026-11-25 15:00:00",
    until_known: true,
    project_id: a,
    task_id: "SPR-1-A-H",
    run_id: null,
    agent: "dev-1",
  };
  setLimitHit(db, hit);
  const now = new Date(2026, 10, 25, 13, 0, 0);

  const list = listAttention(db, { runners: [], now });
  assert.doesNotThrow(() => AttentionListSchema.parse(list));
  assert.deepEqual(list.items.map((i) => i.kind), ["hold", "engine_limit", "budget_stop"]);
  assert.deepEqual(list.items[1], {
    kind: "engine_limit",
    project_id: a,
    project_name: "alpha",
    task_id: "SPR-1-A-H",
    title: "Задача SPR-1-A-H",
    text: "лимит движка claude исчерпан до 2026-11-25 15:00",
    time: "2026-11-25 12:30:15",
    who: "dev-1",
    engine: "claude",
  });

  // время сброса не распознано; задачи нет
  setLimitHit(db, { ...hit, until_known: false, task_id: null });
  const unknown = listAttention(db, { runners: [], now }).items.find((i) => i.kind === "engine_limit")!;
  assert.equal(unknown.text, "лимит движка claude исчерпан до 2026-11-25 15:00 (время сброса не распознано)");
  assert.equal(unknown.task_id, null);
  assert.equal(unknown.title, null);

  // фильтр по другому проекту; отказ уже кончился; проект отключён
  assert.equal(listAttention(db, { runners: [], now, project: b }).items.length, 0);
  assert.equal(listAttention(db, { runners: [], now, project: a }).items.filter((i) => i.kind === "engine_limit").length, 1);
  const later = new Date(2026, 10, 25, 15, 0, 1);
  assert.equal(listAttention(db, { runners: [], now: later }).items.filter((i) => i.kind === "engine_limit").length, 0);
  updateProject(db, a, { archived: true });
  assert.deepEqual(listAttention(db, { runners: [], now }).items, []);
});

test("лимит движка: задачу перенесли на другой движок или закрыли — пункта нет", () => {
  const { db, board, project } = setup();
  const a = project("alpha");
  board.create(a, CreateTaskSchema.parse({ id: "SPR-1-A-L", title: "Лимитная", scope: ["x"] }));
  setLimitHit(db, { engine: "codex", text: "limit", time: "2026-11-25 12:30:15", until: "2026-11-25 15:00:00", until_known: true, project_id: a, task_id: "SPR-1-A-L", run_id: null, agent: "auto-1" });
  const now = new Date(2026, 10, 25, 13, 0, 0);
  const limit = () => listAttention(db, { runners: [], now }).items.filter((i) => i.kind === "engine_limit");
  assert.equal(limit().length, 1);
  assert.equal(limit()[0]!.engine, "codex");
  board.update(a, "SPR-1-A-L", { engine: "codex" });
  assert.equal(limit().length, 1, "движок тот же — пункт остаётся");
  board.update(a, "SPR-1-A-L", { engine: "claude", model: "" });
  assert.equal(limit().length, 0);
});

// Считает вызовы db.prepare во время fn.
function countPrepare(db: DatabaseSync, fn: () => void): number {
  const orig = db.prepare;
  let n = 0;
  db.prepare = function (this: DatabaseSync, sql: string) {
    n++;
    return orig.call(this, sql);
  } as typeof db.prepare;
  try {
    fn();
  } finally {
    db.prepare = orig;
  }
  return n;
}

test("варианты пауз: владелец, сервис, агент, явный ask и сбой", (t) => {
  const { db, board, project, mk } = setup();
  t.after(() => db.close());
  const pid = project("options");
  for (const [suffix, source, reason, expected] of [
    ["O", "owner", "Ждём", ["Продолжай", "Реши сам, как лучше"]],
    ["S", "auto", "Продолжать?", ["Да", "Нет", "Реши сам, как лучше"]],
    ["A", "agent", "A или B?", ["A", "B"]],
    ["F", "auto", "dev завершился, не закрыв задачу", undefined],
  ] as const) {
    const id = `SPR-1-A-${suffix}`;
    mk(pid, id);
    board.hold(pid, id, reason, source);
    const item = find(listAttention(db, { runners: [] }).items, id)!;
    assert.deepEqual(item.options, expected);
    assert.equal(item.kind, suffix === "F" ? "stalled" : source === "agent" ? "question" : "hold");
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM task_questions").get()!.n, 0);
  board.ask(pid, "SPR-1-A-A", { question: "Выбор?", options: ["Мой", "Твой"] });
  assert.deepEqual(find(listAttention(db, { runners: [] }).items, "SPR-1-A-A")!.options, ["Мой", "Твой"]);
  board.ask(pid, "SPR-1-A-A", { question: "Без вариантов?", options: [] });
  assert.deepEqual(find(listAttention(db, { runners: [] }).items, "SPR-1-A-A")!.options, []);
  board.askPermission(pid, "SPR-1-A-A", ["flutter build", "make"]);
  const perm = find(listAttention(db, { runners: [] }).items, "SPR-1-A-A")!;
  assert.equal(perm.kind, "question");
  assert.deepEqual(perm.options, ["Разрешить `flutter build` в проекте", "Не разрешать"]);
  assert.equal(perm.details, "", "служебный JSON разрешения не попадает в «Подробнее» карточки");
});

test("без N+1: один и пять отказов по лимиту на разных задачах", (t) => {
  const { db, project, mk } = setup();
  t.after(() => db.close());
  const pids = [project("limits-one"), project("limits-two")];
  const now = new Date(2026, 10, 25, 13);
  const measure = (n: number) => countPrepare(db, () => {
    const items = listAttention(db, { runners: [], now }).items.filter((i) => i.kind === "engine_limit");
    assert.equal(items.length, n);
    for (let i = 0; i < n; i++) {
      const item = items.find((item) => item.engine === `engine-${i}`)!;
      assert.equal(item.project_id, pids[i % 2]);
      assert.equal(item.project_name, i % 2 === 0 ? "limits-one" : "limits-two");
      assert.equal(item.title, `Задача SPR-1-A-L${i}`);
    }
  });
  let small = 0;
  for (let i = 0; i < 5; i++) {
    const pid = pids[i % 2]!;
    const id = `SPR-1-A-L${i}`;
    mk(pid, id);
    setLimitHit(db, { engine: `engine-${i}`, text: "limit", time: "2026-11-25 12:00:00", until: "2026-11-25 15:00:00", until_known: true, project_id: pid, task_id: id, run_id: null, agent: "dev" });
    if (i === 0) small = measure(1);
  }
  assert.equal(measure(5), small);
});

async function fill(n: number): Promise<number> {
  const { db, board, project, work, closed } = setup();
  const pids = [project("p1"), project("p2")];
  for (let i = 0; i < n; i++) {
    const pid = pids[i % 2]!;
    const id = `SPR-1-A-T${i}`;
    switch (i % 5) {
      case 0:
        work(pid, id);
        board.hold(pid, id, "вопрос", "agent");
        break;
      case 1:
        await closed(pid, id);
        break;
      case 2:
        await closed(pid, id, true);
        break;
      case 3:
        await closed(pid, id);
        board.bounce(pid, id, "конфликт", "main");
        break;
      default:
        work(pid, id);
        await assert.rejects(board.done(pid, id, { review: false, guards: FAIL }));
    }
    insertRunnerExit(db, { project_id: pid, name: `dev-${i}`, time: "2026-11-25 10:00:00", reason: "потолок расхода: $1" });
  }
  let count = 0;
  const calls = countPrepare(db, () => {
    count = listAttention(db, { runners: [] }).items.length;
  });
  assert.equal(count, n * 2);
  return calls;
}

test("идеи: вопрос чата владельцу — пункт idea_waiting с текстом и ссылками; после ответа пропадает", () => {
  const { db, project } = setup();
  const pid = project("qural");
  const other = project("other");
  const T = "2026-11-28 10:00:00";
  const mkChat = (p: number, goal: string) => insertOrchestra(db, { project_id: p, goal, kind: "idea", created: T });
  const ask = (buildId: number, text: string) => {
    insertOrchestraMessage(db, { build_id: buildId, author: "pm", kind: "question", text, created: T, blocking: true, to: ["owner"] });
    insertOrchestraMessage(db, { build_id: buildId, author: "orchestrator", kind: "system", text: WAIT_OWNER_TEXT, created: T });
  };
  // чат №1 остановлен, пока ждал ответа; чат №2 на паузе с тем же вопросом; третий — пауза владельцем (не ждёт)
  const c1 = mkChat(pid, "Чат один");
  ask(c1.build.id, "Кто платит?");
  updateOrchestra(db, c1.orchestra.id, { status: "stopped", updated: "2026-11-28 10:01:00" });
  const c2 = mkChat(pid, "Чат два");
  ask(c2.build.id, "Какой срок?");
  updateOrchestra(db, c2.orchestra.id, { status: "paused", updated: "2026-11-28 10:02:00" });
  const c3 = mkChat(pid, "Пауза владельцем");
  updateOrchestra(db, c3.orchestra.id, { status: "paused", updated: T });
  const c4 = mkChat(other, "Чужой");
  ask(c4.build.id, "Чужой вопрос");
  updateOrchestra(db, c4.orchestra.id, { status: "paused", updated: T });

  const items = () => listAttention(db, { runners: [] }).items.filter((i) => i.kind === "idea_waiting");
  const got = items();
  assert.equal(got.length, 3);
  const one = got.find((i) => i.idea_links?.chat === c1.orchestra.id)!;
  assert.equal(one.text, "Кто платит?");
  assert.equal(one.project_name, "qural");
  assert.equal(one.idea_waiting, "owner_question");
  assert.equal(one.task_id, null);
  assert.equal(got.find((i) => i.idea_links?.chat === c2.orchestra.id)?.text, "Какой срок?");
  assert.equal(listAttention(db, { runners: [], project: pid }).items.filter((i) => i.kind === "idea_waiting").length, 2);
  assert.equal(waitingByProject(listAttention(db, { runners: [] })).get(pid), 2);

  // владелец ответил: оркестр снова идёт — пункт исчезает
  updateOrchestra(db, c1.orchestra.id, { status: "running", updated: "2026-11-28 10:05:00" });
  insertOrchestraMessage(db, { build_id: c1.build.id, author: "owner", kind: "message", text: "Заказчик", created: T });
  insertOrchestraMessage(db, { build_id: c1.build.id, author: "orchestrator", kind: "system", text: "Продолжаем", created: T });
  const after = items();
  assert.equal(after.length, 2);
  assert.ok(!after.some((i) => i.idea_links?.chat === c1.orchestra.id));
});

test("идеи: итог на одобрение — пункт; план на утверждение не дублирует plan_ready", () => {
  const { db, project } = setup();
  const pid = project("alpha");
  const T = "2026-11-28 10:00:00";
  const c = insertOrchestra(db, { project_id: pid, goal: "Итог", kind: "idea", created: T });
  updateOrchestraBuild(db, c.build.id, { status: "summary", summary: "## Вывод\nДелать", updated: T });
  updateOrchestra(db, c.orchestra.id, { status: "summary", updated: T });
  const p = insertPlan(db, { project_id: pid, goal: "Готов", kind: "tasks", engine: "fake", max_turns: 50, created: T });
  updatePlan(db, p.id, { status: "ready", updated: T });
  const items = listAttention(db, { runners: [] }).items;
  assert.equal(items.filter((i) => i.kind === "idea_waiting").length, 1);
  assert.equal(items.find((i) => i.kind === "idea_waiting")?.idea_waiting, "summary");
  assert.equal(items.filter((i) => i.kind === "plan_ready").length, 1);
  AttentionListSchema.parse({ items });
});

test("архивная идея не даёт пунктов в «Ждёт меня» (ни idea_waiting, ни plan_ready/plan_failed); возврат из архива восстанавливает их", () => {
  const { db, project } = setup();
  const pid = project("alpha");
  const T = "2026-11-28 10:00:00";

  // 1. Чат с упавшей ролью
  const c = insertOrchestra(db, { project_id: pid, goal: "Чат со сбоем роли", kind: "idea", created: T });
  insertOrchestraMessage(db, {
    build_id: c.build.id,
    author: "orchestrator",
    kind: "system",
    text: `${ROLE_FAILED_TEXT} pm не ответил дважды.`,
    created: T,
  });
  updateOrchestra(db, c.orchestra.id, { status: "paused", updated: "2026-11-28 10:01:00" });

  // 2. Оркестр с привязанным планом в ready
  const o = insertOrchestra(db, { project_id: pid, goal: "Оркестр с планом", kind: "build", created: T });
  updateOrchestra(db, o.orchestra.id, { status: "summary", updated: "2026-11-28 10:02:00" });
  const linkedPlan = insertPlan(db, { project_id: pid, goal: "План оркестра", kind: "tasks", engine: "fake", max_turns: 50, created: T });
  updatePlan(db, linkedPlan.id, { status: "ready", updated: "2026-11-28 10:02:00" });
  updateOrchestraBuild(db, o.build.id, { plan_id: linkedPlan.id, updated: "2026-11-28 10:02:00" });

  // 3. Отдельный упавший план
  const soloPlan = insertPlan(db, { project_id: pid, goal: "Отдельный план", kind: "tasks", engine: "fake", max_turns: 50, created: T });
  updatePlan(db, soloPlan.id, { status: "failed", error: "упал", updated: "2026-11-28 10:03:00" });

  const before = listAttention(db, { runners: [] });
  assert.equal(before.items.length, 3);
  assert.equal(waitingByProject(before).get(pid), 3);

  archiveIdea(db, `orchestra:${c.orchestra.id}`, "owner", "2026-12-01 11:30:00");
  archiveIdea(db, `orchestra:${o.orchestra.id}`, "owner", "2026-12-01 11:30:00");
  archiveIdea(db, `plan:${soloPlan.id}`, "owner", "2026-12-01 11:30:00");

  const hidden = listAttention(db, { runners: [] });
  assert.deepEqual(hidden.items, []);
  assert.equal(waitingByProject(hidden).get(pid), undefined);

  unarchiveIdea(db, `orchestra:${c.orchestra.id}`);
  unarchiveIdea(db, `orchestra:${o.orchestra.id}`);
  unarchiveIdea(db, `plan:${soloPlan.id}`);

  const restored = listAttention(db, { runners: [] });
  assert.equal(restored.items.length, 3);
  assert.equal(waitingByProject(restored).get(pid), 3);
  assert.ok(restored.items.some((i) => i.kind === "idea_waiting" && i.idea_key === `orchestra:${c.orchestra.id}`));
  assert.ok(restored.items.some((i) => i.kind === "plan_ready" && i.plan_id === linkedPlan.id));
  assert.ok(restored.items.some((i) => i.kind === "plan_failed" && i.plan_id === soloPlan.id));
});

test("без N+1: число запросов одинаково для 5 и 50 задач", async () => {
  const small = await fill(5);
  const big = await fill(50);
  assert.equal(small, big);
  // постоянное число: listIdeas (идеи всех проектов), выключенные автоматизации и запросы MCP
  // и сверка цены с ccusage (cost_drift) добавляют свои выборки, но они не растут с числом задач
  assert.ok(small <= 18, `запросов ${small}`);
});

test("сбой исполнителя: изменённые файлы копии считаются без core.fsmonitor; подменённый .git копии — null, ничего не исполнено", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-att-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const marker = path.join(root, "marker");
  const fsm = path.join(root, "fsmonitor");
  fs.writeFileSync(fsm, `#!/bin/sh\necho fsmonitor >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  await gitOk(repo, ["config", "core.fsmonitor", fsm]);

  const { db, board } = setup();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "real", path: repo, check: "true" }), "2026-11-25 09:00").id;
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-W", title: "w", scope: ["a.txt"], body: DONE_BODY }));
  board.take(pid, "SPR-1-A-W", "dev-1");
  board.hold(pid, "SPR-1-A-W", "dev-1 завершился, не закрыв задачу", "auto");
  const wt = (await ensureTaskWorktree(repo, "SPR-1-A-W")).path;
  fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
  fs.writeFileSync(path.join(wt, "new.txt"), "n\n");

  // контроль: обычный git status в копии запускает подложенный fsmonitor
  execFileSync("git", ["status", "--porcelain"], { cwd: wt, stdio: "ignore" });
  assert.ok(fs.existsSync(marker));
  fs.rmSync(marker);

  const item = () => find(listAttention(db, { runners: [] }).items, "SPR-1-A-W")!;
  assert.equal(item().kind, "stalled");
  // первый вопрос о копии — «пока не знаю», git status идёт в фоне
  assert.equal(item().changed_files, null);
  await changedFilesSettled();
  assert.equal(item().changed_files, 2);
  assert.equal(fs.existsSync(marker), false, "core.fsmonitor из «Ждёт меня» не запускался");

  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(root, "elsewhere")}\n`);
  assert.equal(item().changed_files, null, "подменённый .git — сразу null, прежний ответ не отдаётся");
  await changedFilesSettled();
  assert.equal(item().changed_files, null);
  assert.equal(fs.existsSync(marker), false);
});

test("сбой исполнителя: изменённые файлы — из памяти, пересчёт в фоне раз в 30 с, ответ «Ждёт меня» не ждёт git", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-att-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const { db, board } = setup();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "real", path: repo, check: "true" }), "2026-11-25 09:00").id;
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-W", title: "w", scope: ["a.txt"], body: DONE_BODY }));
  board.take(pid, "SPR-1-A-W", "dev-1");
  board.hold(pid, "SPR-1-A-W", "dev-1 завершился, не закрыв задачу", "auto");
  const wt = (await ensureTaskWorktree(repo, "SPR-1-A-W")).path;
  fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");

  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  forgetChangedFiles();
  const item = () => find(listAttention(db, { runners: [] }).items, "SPR-1-A-W")!;
  assert.equal(item().changed_files, null);
  await changedFilesSettled();
  assert.equal(item().changed_files, 1);
  fs.writeFileSync(path.join(wt, "new.txt"), "n\n");
  now += 29_999;
  assert.equal(item().changed_files, 1, "свежий ответ — без git");
  await changedFilesSettled();
  assert.equal(item().changed_files, 1);
  now += 1;
  assert.equal(item().changed_files, 1, "устарел — прежний ответ сразу, пересчёт в фоне");
  await changedFilesSettled();
  assert.equal(item().changed_files, 2);
  // копию убрали — null без git
  fs.rmSync(wt, { recursive: true, force: true });
  assert.equal(item().changed_files, null);
});
