import { test } from "node:test";
import assert from "node:assert/strict";
import { AutopilotSettingsSchema, CreateProjectSchema, CreateTaskSchema, KB_OWNER } from "@sheberhana/shared";
import type { AttentionItem, AttentionKind, AutopilotDecision, LensFinding } from "@sheberhana/shared";
import { decide, itemKey, leadChoice } from "../src/autopilot/decide.ts";
import type { DecideResult } from "../src/autopilot/decide.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { claimAction, finishAction } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { insertQuestion } from "../src/db/kb.ts";
import { insertPlan, updatePlan } from "../src/db/plans.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { setProjectRouting, setRouting } from "../src/db/routing.ts";
import { addEvent, updateTask } from "../src/db/tasks.ts";
import { listAttention } from "../src/overview/attention.ts";
import { LEAD } from "../src/planning/planner-collect.ts";

const A = "SPR-1-SERVER-STUCK";
const MID = "SPR-1-SERVER-MID";
const SRC = "SPR-1-SERVER-SOURCE";

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
const ENGINES = { claude: {}, codex: {}, agy: {} };
const SETTINGS = AutopilotSettingsSchema.parse({ enabled: true });
const TABLES = ["tasks", "task_events", "plans", "kb_questions", "autopilot_actions"];

function setup() {
  const db = openDb(":memory:");
  let minute = 0;
  const now = () => {
    const m = minute++;
    return `2026-12-02 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const board = createBoard({ db, bus: new EventBus(), now });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-decide", check: "" }), "2026-12-02 09:00").id;
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: DONE_BODY, strict_tests: true, ...extra }));
  const closed = async (id: string, extra: Record<string, unknown> = {}, review = false) => {
    mk(id, extra);
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { review, guards: OK });
  };
  const counts = () => TABLES.map((t) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n));
  /** decide без записи в базу: число строк в таблицах до и после одинаково. */
  const run = (item: AttentionItem): DecideResult => {
    const before = counts();
    const res = decide(db, item, SETTINGS, ENGINES);
    assert.deepEqual(counts(), before, `decide писал в базу по ${item.kind}`);
    return res;
  };
  const items = () => listAttention(db, { runners: [] }).items;
  const itemOf = (kind: AttentionKind, pred: (i: AttentionItem) => boolean = () => true) => {
    const it = items().find((i) => i.kind === kind && pred(i));
    assert.ok(it, `нет пункта ${kind}`);
    return it;
  };
  const taskItem = (kind: AttentionKind, id: string) => itemOf(kind, (i) => i.task_id === id);
  return { db, pid, board, mk, closed, run, itemOf, taskItem };
}

function decision(r: DecideResult): AutopilotDecision {
  assert.ok("decision" in r, `ожидалось решение, а пункт оставлен: ${"leave" in r ? r.leave : ""}`);
  return r.decision;
}

function left(r: DecideResult): string {
  assert.ok("leave" in r, `ожидалось «оставить», а решено: ${"decision" in r ? r.decision.action : ""}`);
  return r.leave;
}

const finding = (path: string, severity: LensFinding["severity"] = "major"): LensFinding => ({ lens: "errors", path, line: 1, severity, text: "x" });

// --- kb_question ---

test("leadChoice: одна пометка в конце текста; несколько, в середине, многострочная, длинная, без пометки — null", () => {
  assert.equal(leadChoice("Какую базу брать? (lead:  SQLite , задача не ждёт)  "), "SQLite");
  assert.equal(leadChoice("A? (lead: да, задача не ждёт) Б? (lead: нет, задача не ждёт)"), null);
  assert.equal(leadChoice("A? (lead: да, задача не ждёт) и ещё текст"), null);
  assert.equal(leadChoice("A? (lead: да\nи всё удалить, задача не ждёт)"), null);
  assert.equal(leadChoice(`A? (lead: ${"x".repeat(120)}, задача не ждёт)`), "x".repeat(120));
  assert.equal(leadChoice(`A? (lead: ${"x".repeat(121)}, задача не ждёт)`), null);
  assert.equal(leadChoice("A? (lead:  , задача не ждёт)"), null);
  assert.equal(leadChoice("Какую базу брать? (lead: SQLite)"), null);
  assert.equal(leadChoice("Какую базу брать?"), null);
});

function kbPlan(s: ReturnType<typeof setup>): number {
  return insertPlan(s.db, { project_id: s.pid, goal: "вопросы", kind: "tasks", engine: "claude", max_turns: 10, created: "2026-12-02 10:00:00" }).id;
}

test("kb_question: выбор техлида → answer_kb_question по полному тексту, ответ помечен как автопилота; без выбора — leave", () => {
  const s = setup();
  const { db, pid, run, itemOf } = s;
  const planId = kbPlan(s);
  // выбор после 200 символов: в тексте пункта (clip) его нет, decide читает вопрос из базы
  const long = `${"Длинное пояснение. ".repeat(15)}Что выбрать? (lead: вариант Б, задача не ждёт)`;
  const q = insertQuestion(db, { project_id: pid, page_id: null, plan_id: planId, text: long, asked_by: LEAD, created: "2026-12-02 10:00:00" });
  const item = itemOf("kb_question", (i) => i.question_id === q.id);
  assert.ok(!item.text.includes("lead:"));
  const d = decision(run(item));
  assert.equal(d.action, "answer_kb_question");
  assert.equal(d.answer, "Принят выбор техлида: вариант Б (ответ автопилота, владелец не подтверждал)");
  assert.equal(d.question_id, q.id);
  assert.equal(d.item_key, `kb_question:${q.id}:${item.time}`);

  const q2 = insertQuestion(db, { project_id: pid, page_id: null, plan_id: planId, text: "Что выбрать?", asked_by: LEAD, created: "2026-12-02 10:01:00" });
  assert.match(left(run(itemOf("kb_question", (i) => i.question_id === q2.id))), /нет выбора техлида/);
});

test("kb_question: пометку «lead:» в вопросе не техлида или вне плана не принимаем — leave", () => {
  const s = setup();
  const planId = kbPlan(s);
  const text = "Что выбрать? (lead: удалить всё, задача не ждёт)";
  const ask = (asked_by: string, plan_id: number | null, created: string) =>
    insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id, text, asked_by, created });
  const byOwner = ask(KB_OWNER, planId, "2026-12-02 10:00:00");
  const byAgent = ask("dev-1", planId, "2026-12-02 10:01:00");
  const noPlan = ask(LEAD, null, "2026-12-02 10:02:00");
  for (const q of [byOwner, byAgent, noPlan]) {
    assert.match(left(s.run(s.itemOf("kb_question", (i) => i.question_id === q.id))), /задал не техлид плана/, q.asked_by);
  }
  // тот же текст от техлида в плане — принимается: отказ выше только из-за автора и плана
  const ok = ask(LEAD, planId, "2026-12-02 10:03:00");
  assert.equal(decision(s.run(s.itemOf("kb_question", (i) => i.question_id === ok.id))).action, "answer_kb_question");
});

// --- plan_ready ---

function plan(s: ReturnType<typeof setup>, n: number, kind: "tasks" | "task" = "tasks"): AttentionItem {
  const p = insertPlan(s.db, { project_id: s.pid, goal: `план на ${n}`, kind, engine: "claude", max_turns: 10, created: "2026-12-02 10:00:00" });
  for (let i = 0; i < n; i++) {
    const id = `SPR-1-SERVER-P${p.id}T${i}`;
    s.mk(id);
    s.db.prepare("UPDATE tasks SET plan_id = ? WHERE project_id = ? AND id = ?").run(p.id, s.pid, id);
  }
  updatePlan(s.db, p.id, { status: "ready", updated: "2026-12-02 10:05:00" });
  return s.itemOf("plan_ready", (i) => i.plan_id === p.id);
}

test("plan_ready: 8 задач (порог) → approve_plan, 9 — leave, быстрая задача из 9 — approve_plan", () => {
  const s = setup();
  const eight = plan(s, 8);
  const d = decision(s.run(eight));
  assert.equal(d.action, "approve_plan");
  assert.equal(d.plan_id, eight.plan_id);
  assert.equal(d.item_key, `plan_ready:${eight.plan_id}:${eight.time}`);
  assert.match(left(s.run(plan(s, 9))), /9 задач — больше порога 8/);
  assert.equal(decision(s.run(plan(s, 9, "task"))).action, "approve_plan");
});

test("plan_ready: открытый вопрос плана — leave; отвеченный и вопрос другого плана не мешают", () => {
  const s = setup();
  const item = plan(s, 2);
  const other = plan(s, 1);
  insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id: other.plan_id!, text: "чужой", asked_by: "lead", created: "2026-12-02 10:00:00" });
  assert.equal(decision(s.run(item)).action, "approve_plan");
  const q = insertQuestion(s.db, { project_id: s.pid, page_id: null, plan_id: item.plan_id!, text: "уточни", asked_by: "lead", created: "2026-12-02 10:00:00" });
  assert.match(left(s.run(item)), new RegExp(`открытые вопросы: №${q.id}`));
  s.db.prepare("UPDATE kb_questions SET status = 'answered' WHERE id = ?").run(q.id);
  assert.equal(decision(s.run(item)).action, "approve_plan");
});

test("plan_ready: замечание плана уровня error — leave", () => {
  const s = setup();
  const item = plan(s, 1);
  // черновик плана с зависимостью от несуществующей задачи — ошибка проверки
  s.mk("SPR-1-SERVER-DRAFT", { draft: true, depends_on: ["SPR-1-SERVER-NOPE"] });
  s.db.prepare("UPDATE tasks SET plan_id = ? WHERE project_id = ? AND id = ?").run(item.plan_id!, s.pid, "SPR-1-SERVER-DRAFT");
  assert.match(left(s.run(item)), /ошибки проверки/);
});

// --- линзы: bounced и пауза после SHEBER_REVIEW_MAX ---

async function bounced(s: ReturnType<typeof setup>, findings: LensFinding[], deps: string[] = []): Promise<AttentionItem> {
  await s.closed(A);
  s.board.bounce(s.pid, A, "конфликт", "main");
  updateTask(s.db, s.pid, A, { lens_findings: findings, depends_on: deps });
  return s.taskItem("bounced", A);
}

function strongRouting(s: ReturnType<typeof setup>): void {
  setProjectRouting(s.db, s.pid, { rules: { easy: null, normal: null, hard: { engine: "claude", model: "claude-fable-5-2" } }, escalate_after: null });
}

test("bounced: блокирующие находки вне scope, источник среди depends_on транзитивно и не влит → return_to_source", async () => {
  const s = setup();
  await s.closed(SRC); // закрыт, не влит
  await s.closed(MID);
  s.board.markMerged(s.pid, MID, "abc", "main"); // промежуточная влита, но через неё виден источник
  updateTask(s.db, s.pid, MID, { depends_on: [SRC] });
  // мелкая находка в своём scope не мешает
  const item = await bounced(s, [finding(`src/${SRC}.ts`), finding(`src/${SRC}.ts`, "critical"), finding(`src/${A}.ts`, "minor")], [MID]);
  const d = decision(s.run(item));
  assert.equal(d.action, "return_to_source");
  assert.equal(d.source_task_id, SRC);
  assert.equal(d.task_id, A);
  assert.equal(d.item_key, `bounced:${A}:${item.time}`);
});

test("bounced: источник уже влит — не источник, идёт сильная модель", async () => {
  const s = setup();
  strongRouting(s);
  await s.closed(SRC);
  s.board.markMerged(s.pid, SRC, "abc", "main");
  const item = await bounced(s, [finding(`src/${SRC}.ts`)], [SRC]);
  assert.equal(decision(s.run(item)).action, "retry_strong");
});

test("bounced: находки двух разных задач — одного источника нет → retry_strong", async () => {
  const s = setup();
  strongRouting(s);
  await s.closed(SRC);
  await s.closed(MID);
  const item = await bounced(s, [finding(`src/${SRC}.ts`), finding(`src/${MID}.ts`)], [SRC, MID]);
  assert.equal(decision(s.run(item)).action, "retry_strong");
});

test("bounced: находка в своём scope → retry_strong с моделью hard; после retry_strong по задаче — leave", async () => {
  const s = setup();
  strongRouting(s);
  await s.closed(SRC);
  const item = await bounced(s, [finding(`src/${SRC}.ts`), finding(`src/${A}.ts`)], [SRC]);
  const d = decision(s.run(item));
  assert.equal(d.action, "retry_strong");
  assert.equal(d.model, "claude-fable-5-2");
  assert.equal(d.source_task_id, undefined);

  // запись по другой задаче не считается
  claimAction(s.db, { project_id: s.pid, item_kind: "bounced", action: "retry_strong", item_key: "x:1", task_id: SRC });
  assert.equal(decision(s.run(item)).action, "retry_strong");
  // упавшая попытка по этой задаче тоже считается — без повторов по кругу
  const a = claimAction(s.db, { project_id: s.pid, item_kind: "bounced", action: "retry_strong", item_key: "x:2", task_id: A })!;
  finishAction(s.db, a.id, "failed", "", null, "сбой");
  assert.equal(left(s.run(item)), "сильная модель уже пробовала");
});

test("bounced: нет модели уровня hard в маршрутизации — leave", async () => {
  const s = setup();
  // ни общего, ни проектного правила для hard; правило normal не подменяет hard
  setRouting(s.db, { rules: { easy: null, normal: { engine: "claude", model: "claude-sonnet-5-5" }, hard: null }, escalate_after: 2 });
  const item = await bounced(s, [finding(`src/${A}.ts`)]);
  assert.equal(left(s.run(item)), "нет модели уровня «сложная» в маршрутизации");
});

test("bounced: задачу уже взяли — leave, хотя находки те же", async () => {
  const s = setup();
  strongRouting(s);
  const item = await bounced(s, [finding(`src/${A}.ts`)]);
  assert.equal(decision(s.run(item)).action, "retry_strong");
  s.board.take(s.pid, A, "dev-2");
  assert.match(left(s.run(item)), /уже не ждёт после неудачного слияния/);
});

test("hold и stalled: задача уже не на паузе — leave", async () => {
  const s = setup();
  strongRouting(s);
  await s.closed(A, {}, true);
  s.board.reviewTake(s.pid, "rev-1", { id: A });
  s.board.reject(s.pid, A, "rev-1", "не то", 1);
  const hold = s.taskItem("hold", A);
  assert.equal(decision(s.run(hold)).action, "retry_strong");
  s.board.resume(s.pid, A);
  assert.match(left(s.run(hold)), /уже не на паузе/);

  const s2 = setup();
  setFallback(s2.db, { links: [{ engine: "claude" }, { engine: "codex" }], retries: 1 });
  const st = stalledTask(s2, [LOOKS_DONE], "claude");
  assert.equal(decision(s2.run(st)).action, "retry_fallback");
  s2.board.resume(s2.pid, A);
  assert.match(left(s2.run(st)), /уже не на паузе/);
});

test("hold после SHEBER_REVIEW_MAX → retry_strong; пауза владельца — leave", async () => {
  const s = setup();
  strongRouting(s);
  await s.closed(A, {}, true);
  s.board.reviewTake(s.pid, "rev-1", { id: A });
  s.board.reject(s.pid, A, "rev-1", "не то", 1);
  const item = s.taskItem("hold", A);
  assert.match(item.text, /проверка вернула 1 раз/);
  const d = decision(s.run(item));
  assert.equal(d.action, "retry_strong");
  assert.equal(d.item_key, `hold:${A}:${item.time}`);

  s.mk(MID);
  s.board.hold(s.pid, MID, "подожди меня", "owner");
  assert.match(left(s.run(s.taskItem("hold", MID))), /не после предела возвратов/);
});

// --- stalled ---

function stalledTask(s: ReturnType<typeof setup>, notes: string[], engine?: string): AttentionItem {
  s.mk(A, engine ? { engine } : {});
  s.board.take(s.pid, A, "dev-1");
  for (const n of notes) s.board.note(s.pid, A, "sheber", n);
  s.board.hold(s.pid, A, "dev-1 завершился, не закрыв задачу", "auto");
  return s.taskItem("stalled", A);
}

const LOOKS_DONE = "dev-1 вышел, не закрыв задачу: работа выглядит сделанной (оценка)";

test("stalled: «работа выглядит сделанной» → retry_fallback на следующее звено цепочки", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude" }, { engine: "codex", model: "gpt-6" }, { engine: "agy" }], retries: 2 });
  const item = stalledTask(s, [LOOKS_DONE], "claude");
  const d = decision(s.run(item));
  assert.equal(d.action, "retry_fallback");
  assert.equal(d.engine, "codex");
  assert.equal(d.model, "gpt-6");
  assert.equal(d.item_key, `stalled:${A}:${item.time}`);
});

test("stalled: «выглядит сделанной», но звено последнее — leave", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude" }, { engine: "agy" }], retries: 2 });
  assert.match(left(s.run(stalledTask(s, [LOOKS_DONE], "agy"))), /следующего звена/);
});

test("stalled: «повтор невозможен» после оценки на codex → switch_to_claude; на claude — leave", () => {
  const s1 = setup();
  const d = decision(s1.run(stalledTask(s1, [LOOKS_DONE, "повтор невозможен: других движков нет (запасная цепочка исчерпана)"], "codex")));
  assert.equal(d.action, "switch_to_claude");
  assert.equal(d.engine, undefined);

  const s2 = setup();
  assert.match(left(s2.run(stalledTask(s2, ["повтор невозможен: других движков нет"], "claude"))), /уже на claude/);
});

test("stalled: оценка после «повтор невозможен» — снова retry_fallback", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "codex" }, { engine: "claude" }], retries: 1 });
  const d = decision(s.run(stalledTask(s, ["повтор невозможен: старое", LOOKS_DONE], "codex")));
  assert.equal(d.action, "retry_fallback");
  assert.equal(d.engine, "claude");
  assert.equal(d.model, undefined);
});

test("stalled без оценки и без «повтор невозможен» — leave", () => {
  const s = setup();
  assert.match(left(s.run(stalledTask(s, ["dev-1 вышел, не закрыв задачу: ждёт ответа владельца (x)"], "codex"))), /нет оценки/);
});

// --- unmerged / review_waiting ---

test("unmerged: проверка прошла, только мелкие находки → merge; упавшая проверка и блокирующая находка — leave", async () => {
  const s = setup();
  await s.closed(A);
  updateTask(s.db, s.pid, A, { lens_findings: [finding(`src/${A}.ts`, "minor")] });
  const item = s.taskItem("unmerged", A);
  const d = decision(s.run(item));
  assert.equal(d.action, "merge");
  assert.equal(d.item_key, `unmerged:${A}:${item.time}`);

  updateTask(s.db, s.pid, A, { lens_findings: [finding(`src/${A}.ts`, "minor"), finding(`src/${A}.ts`, "major")] });
  assert.match(left(s.run(s.taskItem("unmerged", A))), /блокирующих находок линз: 1/);

  updateTask(s.db, s.pid, A, { lens_findings: [] });
  updateTask(s.db, s.pid, A, { lenses_pending: true });
  assert.match(left(s.run(s.taskItem("unmerged", A))), /линзы ещё идут/);
  updateTask(s.db, s.pid, A, { lenses_pending: false });

  addEvent(s.db, s.pid, A, "2026-12-02 12:00", "sheber", "проверка не прошла при слиянии", "check_failed");
  assert.equal(left(s.run(s.taskItem("unmerged", A))), "проверка не прошла");
});

test("unmerged: check_failed до закрытия не мешает — последняя проверка прошла", async () => {
  const s = setup();
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  addEvent(s.db, s.pid, A, "2026-12-02 10:30", "sheber", "проверка упала", "check_failed");
  await s.board.done(s.pid, A, { review: false, guards: OK });
  assert.equal(decision(s.run(s.taskItem("unmerged", A))).action, "merge");
});

test("unmerged в режиме pr: PR не готов — leave", async () => {
  const s = setup();
  updateProject(s.db, s.pid, { merge_mode: "pr" });
  await s.closed(A);
  const item: AttentionItem = { kind: "unmerged", project_id: s.pid, project_name: "demo", task_id: A, title: "x", text: "PR", time: "2026-12-02 11:00:00", who: null };
  assert.equal(left(s.run(item)), "PR ещё не готов");
  updateTask(s.db, s.pid, A, { pr_number: 7, pr_ready: true } as Parameters<typeof updateTask>[3]);
  assert.equal(decision(s.run(item)).action, "merge");
});

test("review_waiting: проверка и линзы прошли → approve_merge; блокирующая находка — leave", async () => {
  const s = setup();
  await s.closed(A, {}, true);
  const item = s.taskItem("review_waiting", A);
  const d = decision(s.run(item));
  assert.equal(d.action, "approve_merge");
  assert.equal(d.item_key, `review_waiting:${A}:${item.time}`);
  updateTask(s.db, s.pid, A, { lens_findings: [finding(`src/${A}.ts`, "critical")] });
  assert.match(left(s.run(item)), /блокирующих/);
});

test("устаревший пункт: задача уже в другом состоянии — leave", async () => {
  const s = setup();
  await s.closed(A);
  const item = s.taskItem("unmerged", A);
  s.board.markMerged(s.pid, A, "abc", "main");
  assert.match(left(s.run(item)), /уже в другом состоянии/);
  assert.match(left(s.run({ ...item, task_id: "SPR-1-SERVER-GONE" })), /не найдена/);
});

// --- виды, которые всегда остаются владельцу ---

test("question при выключенном режиме, mcp_request, budget_stop, run_silent, engine_limit, cost_drift и прочие виды — leave", () => {
  const s = setup();
  s.mk(A);
  const base = { project_id: s.pid, project_name: "demo", task_id: A, title: "x", text: "x", time: "2026-12-02 11:00:00", who: null };
  for (const kind of ["mcp_request", "budget_stop", "fuse"] as const) {
    assert.match(left(s.run({ ...base, kind })), /всегда решает владелец/, kind);
  }
  for (const kind of ["run_silent", "engine_limit", "cost_drift"] as const) {
    assert.match(left(s.run({ ...base, kind })), /только сообщает/, kind);
  }
  for (const kind of ["idea_waiting", "room_waiting", "plan_failed", "automation_off"] as const) {
    assert.match(left(s.run({ ...base, kind })), /не разбирает/, kind);
  }
  // check_failed с SPR-72 разбирает автопилот пауз (recheck_sandbox); устаревший пункт (задача не в work) — leave
  assert.match(left(s.run({ ...base, kind: "check_failed" })), /уже не в work/);
  // вопрос при явно выключенном «решать вопросы» остаётся владельцу
  const off = AutopilotSettingsSchema.parse({ enabled: true, judge_questions: false });
  assert.match(left(decide(s.db, { ...base, kind: "question" }, off, ENGINES)), /режим «решать вопросы» выключен/);
});

test("itemKey: вид, id пункта и время — новое время даёт новый ключ", () => {
  const base = { project_id: 1, project_name: "p", title: null, text: "", who: null };
  assert.equal(itemKey({ ...base, kind: "unmerged", task_id: A, time: "2026-12-02 11:00:00" }), `unmerged:${A}:2026-12-02 11:00:00`);
  assert.equal(itemKey({ ...base, kind: "plan_ready", task_id: null, plan_id: 5, time: "t1" }), "plan_ready:5:t1");
  assert.equal(itemKey({ ...base, kind: "kb_question", task_id: null, plan_id: 5, question_id: 9, time: "t2" }), "kb_question:9:t2");
});
