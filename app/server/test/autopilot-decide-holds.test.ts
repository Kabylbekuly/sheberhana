import { test } from "node:test";
import assert from "node:assert/strict";
import { AutopilotSettingsSchema, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AttentionItem, AutopilotDecision, AutopilotSettings, RoutingSettings } from "@sheberhana/shared";
import { decide, decideScope } from "../src/autopilot/decide.ts";
import type { DecideResult } from "../src/autopilot/decide.ts";
import { ENV_RETRY_MAX } from "../src/autopilot/act-env.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { claimAction, finishAction } from "../src/db/autopilot.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setRouting } from "../src/db/routing.ts";
import { insertRun } from "../src/db/runs.ts";
import { addEvent, getTask, listTasks } from "../src/db/tasks.ts";
import { listAttention } from "../src/overview/attention.ts";

// Маршрут паузы по виду (SPR-72-SERVER-HOLD_ROUTER): decide по classifyHold выбирает выход, ничего не записывая.

const A = "SPR-1-SERVER-HELD";
const ENGINES = { claude: {}, codex: {}, agy: {} };
const NO_RULES: RoutingSettings = { rules: { easy: null, normal: null, hard: null }, escalate_after: 2 };
const SETTINGS = AutopilotSettingsSchema.parse({ enabled: true });
const BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const TABLES = ["tasks", "task_events", "task_questions", "plans", "kb_questions", "autopilot_actions", "runs", "usage", "owner_todos"];

function setup() {
  const db = openDb(":memory:");
  let minute = 0;
  const now = () => {
    const m = minute++;
    return `2026-12-09 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const board = createBoard({ db, bus: new EventBus(), now });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-decide-holds", check: "" }), "2026-12-09 09:00").id;
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: BODY, ...extra }));
  const mkRun = (taskId: string, engine: string, model?: string) =>
    insertRun(db, { project_id: pid, task_id: taskId, agent: "dev-1", role: "worker", engine, ...(model !== undefined ? { model } : {}), started: now() + ":00" });
  const itemOf = (kind: AttentionItem["kind"], id = A): AttentionItem => {
    const it = listAttention(db, { runners: [] }).items.find((i) => i.kind === kind && i.task_id === id);
    assert.ok(it, `нет пункта ${kind} по ${id}`);
    return it;
  };
  /** Вопрос исполнителя (sheber ask) — пункт question. */
  const ask = (question: string, options: string[] = [], id = A): AttentionItem => {
    mk(id);
    board.take(pid, id, "dev-1");
    board.ask(pid, id, { question, options });
    return itemOf("question", id);
  };
  /** Техническая пауза сервиса — пункт hold или stalled (по тексту причины). */
  const autoHold = (reason: string, id = A): AttentionItem => {
    mk(id);
    board.take(pid, id, "dev-1");
    board.hold(pid, id, reason, "auto");
    const it = listAttention(db, { runners: [] }).items.find((i) => i.task_id === id && (i.kind === "hold" || i.kind === "stalled"));
    assert.ok(it, `нет пункта паузы по ${id}`);
    return it;
  };
  const counts = () => TABLES.map((t) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n));
  const run = (item: AttentionItem, settings: AutopilotSettings = SETTINGS): DecideResult => {
    const before = counts();
    const res = decide(db, item, settings, ENGINES);
    assert.deepEqual(counts(), before, "decide писал в базу");
    return res;
  };
  const runScope = (id: string, settings: AutopilotSettings = SETTINGS): DecideResult => {
    const before = counts();
    const res = decideScope(db, getTask(db, pid, id)!, settings, ENGINES);
    assert.deepEqual(counts(), before, "decideScope писал в базу");
    return res;
  };
  return { db, pid, board, mk, mkRun, ask, autoHold, itemOf, run, runScope };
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

test("вид env: пауза «сбой окружения» и stalled «не запустился» → retry_env; после ENV_RETRY_MAX → repair_env", () => {
  const s = setup();
  s.mkRun(A, "codex", "gpt-6");
  const hold = s.autoHold("сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (оценка Jev, уверенность 90%)");
  assert.equal(hold.kind, "hold");
  const d = decision(s.run(hold));
  assert.equal(d.action, "retry_env");
  assert.equal(d.task_id, A);
  assert.equal(d.item_key, `hold:${A}:${hold.time}`);

  const stalled = s.autoHold("движок codex не запустился (код 127): command not found", "SPR-1-SERVER-START");
  assert.equal(stalled.kind, "stalled");
  assert.equal(decision(s.run(stalled)).action, "retry_env");

  // прошлые retry_env считаются (включая упавшие): на пределе — задача-починка
  for (let i = 0; i < ENV_RETRY_MAX; i++) {
    const a = claimAction(s.db, { project_id: s.pid, item_kind: "hold", action: "retry_env", item_key: `env:${i}`, task_id: A })!;
    finishAction(s.db, a.id, i === 0 ? "failed" : "ok", "", null, i === 0 ? "сбой" : "");
  }
  // тот же пункт после предела повторов — задача-починка вместо ещё одного повтора
  const d2 = decision(s.run(hold));
  assert.equal(d2.action, "repair_env");
  assert.match(d2.reason, new RegExp(`повторов уже ${ENV_RETRY_MAX}`));
});

test("вид permission: вопрос о разрешении команды → judge_permission", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  s.board.askPermission(s.pid, A, ["make all"]);
  const d = decision(s.run(s.itemOf("question")));
  assert.equal(d.action, "judge_permission");
  assert.equal(d.item_kind, "question");
});

test("вид card: противоречие в карточке → rewrite_card с техлидом другого движка/модели", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("в карточке противоречие: цель требует одно, критерии другое — как делать?");
  const d = decision(s.run(item));
  assert.equal(d.action, "rewrite_card");
  assert.equal(d.engine, "codex");
  assert.equal(d.model, "gpt-6");
  assert.match(d.reason, /карточка неясна/);
  // судьи/техлида нет — leave с причиной выбора
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }], retries: 1 });
  assert.match(left(s.run(item)), /других кандидатов нет/);
});

test("вид sandbox_check: пункт check_failed и пауза про песочницу → recheck_sandbox", () => {
  const s = setup();
  s.mk(A);
  s.board.take(s.pid, A, "dev-1");
  addEvent(s.db, s.pid, A, "2026-12-09 10:30", "sheber", "проверка не прошла при закрытии", "check_failed");
  const item = s.itemOf("check_failed");
  const d = decision(s.run(item));
  assert.equal(d.action, "recheck_sandbox");
  assert.equal(d.item_kind, "check_failed");
  assert.equal(d.item_key, `check_failed:${A}:${item.time}`);

  const hold = s.autoHold("тесты падают в песочнице: sandbox-exec не применяется (EPERM)", "SPR-1-SERVER-SAND");
  assert.equal(decision(s.run(hold)).action, "recheck_sandbox");
});

test("вид human: оплатить подписку и проверить в своём аккаунте → close_owner_todo", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("оплатить подписку и проверить сайт в своём аккаунте", ["Сделано", "Не нужно"]);
  const d = decision(s.run(item));
  assert.equal(d.action, "close_owner_todo");
  assert.equal(d.task_id, A);
});

test("вид owner_only: ключ API и потолок расхода → leave «тема для владельца», задача не тронута", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const key = s.ask("нужен ключ API для внешнего сервиса — где взять?");
  assert.match(left(s.run(key)), /^тема для владельца: .*ключи и секреты/);
  const spend = s.ask("поднять потолок расхода проекта?", [], "SPR-1-SERVER-SPEND");
  assert.match(left(s.run(spend)), /^тема для владельца: .*деньги и расход/);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
});

test("вид question: обычный вопрос — judge_answer (ветка SPR-71 не изменилась)", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const item = s.ask("Как назвать функцию?", ["fetchData", "loadData"]);
  const d = decision(s.run(item));
  assert.equal(d.action, "judge_answer");
  assert.equal(d.engine, "codex");
});

test("пауза владельца и неизвестная авто-пауза остаются владельцу; предел возвратов — как раньше", () => {
  const s = setup();
  s.mk(A);
  s.board.hold(s.pid, A, "подожди меня", "owner");
  assert.match(left(s.run(s.itemOf("hold"))), /не после предела возвратов/);

  s.board.resume(s.pid, A);
  s.board.hold(s.pid, A, "зацикливание: агент повторяет одно действие", "auto");
  assert.match(left(s.run(s.itemOf("hold"))), /не после предела возвратов/);
});

test("judge_questions false: вопросы и паузы остаются владельцу (как в SPR-71)", () => {
  const s = setup();
  s.mkRun(A, "claude", "sonnet");
  const off = settings({ judge_questions: false });
  const q = s.ask("оплатить подписку и проверить сайт в своём аккаунте");
  assert.match(left(s.run(q, off)), /режим «решать вопросы» выключен/);
  const hold = s.autoHold("сбой окружения, повтор на другом движке не поможет", "SPR-1-SERVER-OFF");
  assert.match(left(s.run(hold, off)), /не после предела возвратов/);
  const stalled = s.autoHold("движок codex не запустился (код 127)", "SPR-1-SERVER-OFF2");
  assert.equal(stalled.kind, "stalled");
  assert.match(left(s.run(stalled, off)), /нет оценки/);
  s.mk("SPR-1-SERVER-CF");
  s.board.take(s.pid, "SPR-1-SERVER-CF", "dev-1");
  addEvent(s.db, s.pid, "SPR-1-SERVER-CF", "2026-12-09 10:30", "sheber", "проверка не прошла", "check_failed");
  assert.match(left(s.run(s.itemOf("check_failed", "SPR-1-SERVER-CF"), off)), /не разбирает/);
});

test("stalled: прежние ветки не изменились — «выглядит сделанной» → retry_fallback, «повтор невозможен» → switch_to_claude", () => {
  const s = setup();
  s.mk(A, { engine: "codex" });
  s.board.take(s.pid, A, "dev-1");
  s.board.note(s.pid, A, "sheber", "dev-1 вышел, не закрыв задачу: работа выглядит сделанной (оценка)");
  s.board.hold(s.pid, A, "dev-1 завершился, не закрыв задачу", "auto");
  assert.equal(decision(s.run(s.itemOf("stalled"))).action, "retry_fallback");

  s.board.resume(s.pid, A);
  s.board.take(s.pid, A, "dev-1");
  s.board.note(s.pid, A, "sheber", "повтор невозможен: других движков нет (запасная цепочка исчерпана)");
  s.board.hold(s.pid, A, "dev-1 завершился, не закрыв задачу", "auto");
  assert.equal(decision(s.run(s.itemOf("stalled"))).action, "switch_to_claude");
});

test("decideScope: new с пустым scope → rewrite_card с ключом scope:<id>:<updated>; занятая и заполненная — leave", () => {
  const s = setup();
  s.mk(A, { scope: [] });
  const task = getTask(s.db, s.pid, A)!;
  const d = decision(s.runScope(A));
  assert.equal(d.action, "rewrite_card");
  assert.equal(d.item_key, `scope:${A}:${task.updated}`);
  assert.equal(d.engine, "claude");
  assert.match(d.reason, /пустой scope/);
  // правка карточки (новое updated) даёт новый ключ
  s.board.update(s.pid, A, { title: "новое название" });
  const d2 = decision(s.runScope(A));
  assert.notEqual(d2.item_key, d.item_key);

  assert.match(left(s.runScope(A, settings({ judge_questions: false }))), /режим «решать вопросы» выключен/);
  s.board.update(s.pid, A, { scope: ["src/a.ts"] });
  assert.match(left(s.runScope(A)), /не в new с пустым scope/);
  s.board.update(s.pid, A, { scope: [] });
  s.board.take(s.pid, A, "dev-1");
  assert.match(left(s.runScope(A)), /не в new с пустым scope/);
  assert.equal(listTasks(s.db, s.pid).length, 1);
});
