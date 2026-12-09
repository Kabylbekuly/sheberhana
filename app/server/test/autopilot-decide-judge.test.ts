import { test } from "node:test";
import assert from "node:assert/strict";
import { AutopilotSettingsSchema, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AttentionItem, AutopilotDecision, AutopilotSettings, RoutingSettings } from "@sheberhana/shared";
import { decide } from "../src/autopilot/decide.ts";
import type { DecideResult } from "../src/autopilot/decide.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { claimAction, finishAction } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setRouting } from "../src/db/routing.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { listAttention } from "../src/overview/attention.ts";

const A = "SPR-1-SERVER-ASKED";
const ENGINES = { claude: {}, codex: {}, agy: {} };
const NO_RULES: RoutingSettings = { rules: { easy: null, normal: null, hard: null }, escalate_after: 2 };
const SETTINGS = AutopilotSettingsSchema.parse({ enabled: true });
const BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const TABLES = ["tasks", "task_events", "task_questions", "plans", "kb_questions", "autopilot_actions", "runs", "usage"];

function setup() {
  const db = openDb(":memory:");
  let minute = 0;
  const now = () => {
    const m = minute++;
    return `2026-12-09 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const board = createBoard({ db, bus: new EventBus(), now });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-decide-judge", check: "" }), "2026-12-09 09:00").id;
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  const mkRun = (taskId: string, engine: string, model?: string) =>
    insertRun(db, { project_id: pid, task_id: taskId, agent: "dev-1", role: "worker", engine, ...(model !== undefined ? { model } : {}), started: now() + ":00" });
  /** Вопрос исполнителя через доску: задача в work, пауза sheber ask — пункт question в «Ждёт меня». */
  const ask = (question: string, options: string[] = [], id = A): AttentionItem => {
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: BODY }));
    board.take(pid, id, "dev-1");
    board.ask(pid, id, { question, options });
    const it = listAttention(db, { runners: [] }).items.find((i) => i.kind === "question" && i.task_id === id);
    assert.ok(it, `нет пункта question по ${id}`);
    return it;
  };
  const counts = () => TABLES.map((t) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n));
  /** decide без записи в базу: число строк в таблицах до и после одинаково. */
  const run = (item: AttentionItem, settings: AutopilotSettings = SETTINGS): DecideResult => {
    const before = counts();
    const res = decide(db, item, settings, ENGINES);
    assert.deepEqual(counts(), before, "decide писал в базу по question");
    return res;
  };
  return { db, pid, board, ask, mkRun, run };
}

function decision(r: DecideResult): AutopilotDecision {
  assert.ok("decision" in r, `ожидалось решение, а пункт оставлен: ${"leave" in r ? r.leave : ""}`);
  return r.decision;
}

function left(r: DecideResult): string {
  assert.ok("leave" in r, `ожидалось «оставить», а решено: ${"decision" in r ? r.decision.action : ""}`);
  return r.leave;
}

const settings = (extra: Record<string, unknown>) => AutopilotSettingsSchema.parse({ enabled: true, ...extra });

test("question: judge_questions false — leave; поле не задано — включено; enabled false с judge_questions true — judge_answer", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("Какой вариант API взять: первый или второй?", ["Первый", "Второй"]);
  for (const enabled of [true, false]) {
    assert.match(left(s.run(item, settings({ enabled, judge_questions: false }))), /вопросы решает владелец \(режим «решать вопросы» выключен\)/);
  }
  // поле не задано — режим включён
  assert.equal(decision(s.run(item, settings({}))).action, "judge_answer");
  // enabled выключен, но судья вопросов включён явно — вопрос всё равно решается
  assert.equal(decision(s.run(item, settings({ enabled: false, judge_questions: true }))).action, "judge_answer");
});

test("question: обычный вопрос — judge_answer с судьёй другого движка/модели и полями спросившего", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("Как назвать функцию?", ["fetchData", "loadData"]);
  const d = decision(s.run(item));
  assert.equal(d.action, "judge_answer");
  assert.equal(d.item_kind, "question");
  assert.equal(d.item_key, `question:${A}:${item.time}`);
  assert.equal(d.project_id, s.pid);
  assert.equal(d.task_id, A);
  // сначала другой движок
  assert.equal(d.engine, "codex");
  assert.equal(d.model, "gpt-6");
  assert.equal(d.asker_engine, "claude");
  assert.equal(d.asker_model, "sonnet");
  assert.match(d.reason, /не спросивший \(claude\/sonnet\) — судья codex\/gpt-6/);

  // другого движка нет — другая модель того же движка
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }], retries: 1 });
  const d2 = decision(s.run(item));
  assert.equal(d2.engine, "claude");
  assert.equal(d2.model, "opus");
});

test("question: чередование судей — после записи judge_answer выбирается следующий кандидат", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }, { engine: "agy" }], retries: 1 });
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("Какой вариант API взять?", ["Первый", "Второй"]);
  assert.equal(decision(s.run(item)).engine, "codex");
  const a = claimAction(s.db, { project_id: s.pid, item_kind: "question", action: "judge_answer", item_key: "q:1", created: "2026-12-09 11:00:00" })!;
  finishAction(s.db, a.id, "ok", "судья ответил", null, "", {
    question: "Какой вариант API взять?",
    options: ["Первый", "Второй"],
    answer: "Первый",
    engine: "codex",
    model: "gpt-6",
    reason: "Первый проще.",
    confidence: 0.9,
  });
  const d = decision(s.run(item));
  assert.equal(d.engine, "agy");
  assert.match(d.reason, /чередование/);
});

test("question: бюджет, ключ, удаление, пуш (и слово в вариантах) — leave «тема для владельца: …»", () => {
  const s = setup();
  const cases: Array<[string, string[], RegExp]> = [
    ["Сколько бюджета заложить на план?", [], /деньги/],
    ["Какой токен подставить в запрос?", [], /секрет/],
    ["Удалить старые ветки?", ["Да", "Нет"], /удален/],
    ["Можно пушить в main?", [], /пуш/],
    ["Что сделать?", ["Ничего", "Сделать push"], /пуш/],
  ];
  for (const [i, [question, options, topic]] of cases.entries()) {
    const id = `SPR-1-SERVER-TOPIC${i}`;
    s.mkRun(id, "claude", "sonnet");
    const r = left(s.run(s.ask(question, options, id)));
    assert.match(r, /^тема для владельца: /, question);
    assert.match(r, topic, question);
  }
});

test("question: вопрос о разрешении команды узнаётся по details — judge_permission (SPR-72 HOLD_ROUTER)", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.board.create(s.pid, CreateTaskSchema.parse({ id: A, title: "x", scope: [`src/${A}.ts`], body: BODY }));
  s.board.take(s.pid, A, "dev-1");
  s.board.askPermission(s.pid, A, ["make all"]);
  const item = listAttention(s.db, { runners: [] }).items.find((i) => i.kind === "question" && i.task_id === A);
  assert.ok(item);
  // «Ждёт меня» скрывает details разрешения — decide читает их из task_questions
  assert.equal(item.details, "");
  const d = decision(s.run(item));
  assert.equal(d.action, "judge_permission");
  assert.equal(d.task_id, A);
});

test("question: mcp_request, budget_stop, fuse — leave при включённом режиме", () => {
  const s = setup();
  const item = s.ask("Какой вариант API взять?");
  for (const kind of ["mcp_request", "budget_stop", "fuse"] as const) {
    assert.match(left(s.run({ ...item, kind })), /всегда решает владелец/, kind);
  }
});

test("question: единственный кандидат — сам спросивший → leave; кандидатов нет совсем → leave", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }], retries: 1 });
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("Как назвать функцию?", ["fetchData", "loadData"]);
  assert.match(left(s.run(item)), /спросивший claude\/sonnet — других кандидатов нет/);

  setFallback(s.db, { links: [{ engine: "ghost" }], retries: 1 });
  assert.match(left(s.run(item)), /кандидатов нет/);
});

test("question: задача не на паузе, нет текста вопроса, нет задачи — leave", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("Какой вариант API взять?");
  assert.equal(decision(s.run(item)).action, "judge_answer");

  for (const question of [null, "", "   "]) {
    assert.match(left(s.run({ ...item, question })), /нет текста вопроса/);
  }
  assert.match(left(s.run({ ...item, task_id: null })), /в пункте нет задачи/);
  assert.match(left(s.run({ ...item, task_id: "SPR-1-SERVER-GONE" })), /не найдена/);

  s.board.resume(s.pid, A);
  assert.match(left(s.run(item)), /уже не на паузе/);
});

test("question: спросивший неизвестен (запусков нет) — судья есть, asker-полей нет", () => {
  const s = setup();
  const item = s.ask("Какой вариант API взять?");
  const d = decision(s.run(item));
  assert.equal(d.action, "judge_answer");
  assert.equal(d.engine, "claude");
  assert.equal(d.model, "sonnet");
  assert.equal(d.asker_engine, undefined);
  assert.equal(d.asker_model, undefined);
  assert.match(d.reason, /спросивший неизвестен/);
});

test("question: модель спросившего неизвестна — только другой движок; asker_model не задан", () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }], retries: 1 });
  const r = s.mkRun(A, "claude", "");
  insertUsage(s.db, { run_id: r.id, status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0, model: "" });
  const item = s.ask("Как назвать функцию?");
  assert.match(left(s.run(item)), /других кандидатов нет/);

  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex" }], retries: 1 });
  const d = decision(s.run(item));
  assert.equal(d.engine, "codex");
  assert.equal(d.model, undefined);
  assert.equal(d.asker_engine, "claude");
  assert.equal(d.asker_model, undefined);
});
