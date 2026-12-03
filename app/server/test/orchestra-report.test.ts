import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPlan } from "../src/db/plans.ts";
import { getTask, updateTask } from "../src/db/tasks.ts";
import {
  createOrchestraBuild,
  getOrchestra,
  insertOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  listOrchestraMessages,
  updateOrchestra,
  updateOrchestraBuild,
} from "../src/db/orchestra.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { setPlanApproved, setPlanParallel } from "../src/planning/swarm-store.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { createOrchestraReporter, orchestraReport, REPORT_READY_TEXT } from "../src/orchestra/report.ts";
import { TECHLEAD_ANSWER } from "../src/orchestra/curator.ts";

const MAIN = "SPR-1-SERVER-MAIN";
const API = "SPR-1-SERVER-API";
const FEED = "SPR-1-WEB-FEED";
const OTHER = "SPR-1-SERVER-OTHER";

/** Заготовленный оркестр в рое: 2 сборки чата, 2 подзадачи роя, вопросы куратору, расход чата и задач. */
function world() {
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/sheber-report-demo", check: "true" }), "2026-11-27 10:00");
  const pid = project.id;
  const agent = (name: string, model: string) =>
    insertAgent(db, { name, role: "worker", engine: "claude", model, allowed_commands: [] });
  const analyst = agent("analyst-sonnet", "claude-sonnet-5-5");
  const techlead = agent("techlead-opus", "claude-opus-5-5");
  const created = "2026-11-27 10:00:00";
  const { orchestra, build: build1 } = insertOrchestra(db, { project_id: pid, goal: "Новостной портал", created });
  insertOrchestraRole(db, { build_id: build1.id, key: "analyst", title: "Аналитик", rights: "worker", phase: "need", agent_id: analyst.id });
  insertOrchestraRole(db, { build_id: build1.id, key: "techlead", title: "Техлид", rights: "worker", phase: "build", agent_id: techlead.id });
  updateOrchestraBuild(db, build1.id, { status: "rebuilt", updated: created });
  const build2 = createOrchestraBuild(db, orchestra.id, "2026-11-27 10:30:00");
  updateOrchestraBuild(db, build2.id, { status: "approved", updated: "2026-11-27 10:40:00" });
  const planId = insertPlan(db, { project_id: pid, goal: "цель", kind: "task", engine: "claude", max_turns: 10, created }).id;
  updateOrchestraBuild(db, build2.id, { plan_id: planId, updated: "2026-11-27 10:40:00" });
  updateOrchestra(db, orchestra.id, { status: "swarm", plan_id: planId, main_task_id: MAIN, updated: "2026-11-27 10:41:00" });
  setPlanParallel(db, planId, 2);
  setPlanApproved(db, planId, "2026-11-27 10:41:00");

  // расход чата: два запуска разговора (по одному на сообщение с run_id), один запуск — без сообщения
  const chatRun = (cost: number) => {
    const run = insertRun(db, {
      project_id: pid,
      task_id: null,
      agent: "analyst-sonnet",
      agent_id: analyst.id,
      role: "worker",
      engine: "claude",
      model: "claude-sonnet-5-5",
      started: created,
    });
    insertUsage(db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "claude-sonnet-5-5" });
    return run.id;
  };
  const msg = (buildId: number, author: string, kind: "message" | "question" | "system", round: number, extra: Partial<Parameters<typeof insertOrchestraMessage>[1]> = {}) =>
    insertOrchestraMessage(db, { build_id: buildId, author, kind, text: `${author} ${kind} ${round}`, round, created, ...extra });

  msg(build1.id, "analyst", "message", 1, { run_id: chatRun(0.5) });
  msg(build2.id, "analyst", "message", 1, { run_id: chatRun(0.25) });
  msg(build2.id, "orchestrator", "system", 2);
  // вопрос куратору (техлиду) и вопрос владельцу; владелец отвечает на свой
  msg(build2.id, "orchestrator", "question", 2, { task_id: API, to: ["techlead"], text: "Какой формат ленты?" });
  const q2 = msg(build2.id, "orchestrator", "question", 2, { task_id: FEED, to: ["owner"], text: "Нужна ли картинка?" });
  insertOrchestraMessage(db, { build_id: build2.id, author: "owner", to: [], kind: "message", text: "Да, с картинкой", reply_to: q2.id, created });

  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: MAIN, title: "Лента новостей", scope: ["src/feed.ts"] }), { planId });
  board.create(pid, CreateTaskSchema.parse({ id: API, title: "API ленты", scope: ["src/api.ts"], parent_id: MAIN }), { planId });
  board.create(pid, CreateTaskSchema.parse({ id: FEED, title: "Страница ленты", scope: ["src/web.ts"], parent_id: MAIN }), { planId });
  board.create(pid, CreateTaskSchema.parse({ id: OTHER, title: "Чужая задача", scope: ["src/other.ts"] }));
  // подзадачи влиты; расход задач: два запуска по API (0.4 и 0.1), один по FEED (0.2)
  updateTask(db, pid, API, { status: "done", merged: "abc1234" });
  updateTask(db, pid, FEED, { status: "done", merged: "def5678" });
  board.note(pid, API, "techlead", `${TECHLEAD_ANSWER} Лента — JSON, по 20 записей`);
  for (const [taskId, cost] of [
    [API, 0.4],
    [API, 0.1],
    [FEED, 0.2],
  ] as const) {
    const run = insertRun(db, { project_id: pid, task_id: taskId, agent: "techlead-opus", agent_id: techlead.id, role: "worker", engine: "claude", model: "claude-opus-5-5", started: created });
    insertUsage(db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "claude-opus-5-5" });
  }
  return { db, bus, board, pid, orchestraId: orchestra.id, planId, build1, build2 };
}

test("orchestraReport: цель, чат, команда, рой, вопросы и задачи — из данных оркестра", () => {
  const w = world();
  const o = getOrchestra(w.db, w.orchestraId)!;
  const text = orchestraReport(w.db, o);

  assert.match(text, /^# Отчёт оркестра/m);
  assert.match(text, /Новостной портал/);
  // сборки: две, одобрена вторая
  assert.match(text, /сборок: 2, одобрена: №2/);
  // чат: 6 сообщений по двум сборкам, раундов 2, расход чата 0.5 + 0.25
  assert.match(text, /сообщений: 6, раундов: 2/);
  assert.match(text, /расход чата: \$0\.75/);
  // команда: роли сборки с моделями
  assert.match(text, /Аналитик · claude-sonnet-5-5/);
  assert.match(text, /Техлид · claude-opus-5-5/);
  // рой: подзадачи влиты 2 из 2, запуски по подзадачам 3, расход задач 0.4 + 0.1 + 0.2
  assert.match(text, /подзадачи влиты: 2 из 2/);
  assert.match(text, /запуски: 3/);
  assert.match(text, /расход задач: \$0\.70/);
  // вопросы куратору: 2 вопроса; техлид ответил в журнал задачи (1), владелец ответил на свой вопрос (1)
  assert.match(text, /вопросов куратору: 2 \(ответил техлид: 1, ответил владелец: 1\)/);
  // задачи плана: ID, название, статус (главная без подзадач — в списке тоже)
  assert.match(text, new RegExp(`- ${API} — API ленты — done`));
  assert.match(text, new RegExp(`- ${FEED} — Страница ленты — done`));
  assert.doesNotMatch(text, new RegExp(OTHER));
});

test("главная задача роя закрылась → оркестр done с непустым отчётом и сообщением в чат", () => {
  const w = world();
  createOrchestraReporter({ db: w.db, bus: w.bus });
  w.board.closeParent(w.pid, MAIN, "закрыта сама");

  assert.equal(getTask(w.db, w.pid, MAIN)!.status, "done");
  const o = getOrchestra(w.db, w.orchestraId)!;
  assert.equal(o.status, "done");
  assert.match(o.report, /Новостной портал/);
  assert.match(o.report, /расход чата: \$0\.75/);
  const last = listOrchestraMessages(w.db, w.build2.id).at(-1)!;
  assert.equal(last.kind, "system");
  assert.equal(last.text, REPORT_READY_TEXT);
});

test("посторонняя задача закрылась — оркестр не меняется", () => {
  const w = world();
  createOrchestraReporter({ db: w.db, bus: w.bus });
  const before = getOrchestra(w.db, w.orchestraId)!;
  const other = updateTask(w.db, w.pid, OTHER, { status: "done", merged: "999" });
  w.bus.emit({ type: "task.changed", project_id: w.pid, task: other });
  const after = getOrchestra(w.db, w.orchestraId)!;
  assert.equal(after.status, "swarm");
  assert.equal(after.report, "");
  assert.equal(after.updated, before.updated);
});

test("главная задача ещё не done (например, new) — оркестр не закрывается", () => {
  const w = world();
  createOrchestraReporter({ db: w.db, bus: w.bus });
  w.bus.emit({ type: "task.changed", project_id: w.pid, task: getTask(w.db, w.pid, MAIN)! });
  assert.equal(getOrchestra(w.db, w.orchestraId)!.status, "swarm");
});

test("resume: оркестр в swarm, чья главная уже done (закрылась без событий), — закрывается при старте", () => {
  const w = world();
  updateTask(w.db, w.pid, MAIN, { status: "done", merged: "fff" });
  const reporter = createOrchestraReporter({ db: w.db, bus: w.bus });
  reporter.resume();
  const o = getOrchestra(w.db, w.orchestraId)!;
  assert.equal(o.status, "done");
  assert.match(o.report, /подзадачи влиты: 2 из 2/);
  reporter.dispose();
});

test("после dispose событие главной задачи больше не закрывает оркестр", () => {
  const w = world();
  const reporter = createOrchestraReporter({ db: w.db, bus: w.bus });
  reporter.dispose();
  w.board.closeParent(w.pid, MAIN, "закрыта сама");
  assert.equal(getOrchestra(w.db, w.orchestraId)!.status, "swarm");
});
