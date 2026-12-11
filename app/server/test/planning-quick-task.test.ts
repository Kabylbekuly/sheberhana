import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, PlanApproveResultSchema, PlanDetailSchema, PlanDiscardResultSchema, PlanSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { getPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { getRun } from "../src/db/runs.ts";
import { getTask, getTaskDetail, listTasks, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerPlans } from "../src/api/plans.ts";
import { createPlanner } from "../src/planning/planner.ts";

// Быстрая задача на поддельном техлиде: текст владельца → план вида task → утверждение → задача и подзадачи.

const MAIN = "SPR-1-QUICK-ADD_THEME";
const PARTS = ["SPR-1-QUICK-ADD_TOKENS", "SPR-1-QUICK-ADD_TOGGLE", "SPR-1-QUICK-SAVE_CHOICE"];
const TEXT = "Добавить тёмную тему.\nПереключатель в шапке, выбор запоминается.";

function taskFile(id: string, o: { parent?: string; scope: string; depends?: string }): string {
  return [
    "---",
    `id: ${id}`,
    `title: Задача ${id}`,
    ...(o.parent !== undefined ? [`parent: ${o.parent}`] : []),
    "priority: P1",
    `scope: ${o.scope}`,
    `depends_on: ${o.depends ?? ""}`,
    "check:",
    "complexity: normal",
    "---",
    "",
    `# ${id}`,
    "",
    "## Цель",
    `Текст задачи ${id}.`,
    "",
    "## Что сделать",
    "- [ ] сделать",
    "",
    "## Критерии готовности",
    "- [ ] работает",
    "",
  ].join("\n");
}

const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 2,
  input: 10,
  output: 5,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "quick-1",
};

/** Поддельный техлид: что писать — по метке в тексте владельца. */
function quickAdapter(jobs: EngineJob[], name = "quick"): EngineAdapter {
  return {
    name,
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      jobs.push(job);
      const dir = job.outDir!;
      const put = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
      if (job.prompt.includes("QUICK_TWO_MAINS")) {
        put(`${MAIN}.md`, taskFile(MAIN, { scope: "a.ts" }));
        put(`${PARTS[0]}.md`, taskFile(PARTS[0]!, { scope: "b.ts" }));
      } else if (job.prompt.includes("QUICK_FOREIGN_PARENT")) {
        put(`${MAIN}.md`, taskFile(MAIN, { scope: "a.ts" }));
        put(`${PARTS[0]}.md`, taskFile(PARTS[0]!, { parent: MAIN, scope: "b.ts" }));
        put(`${PARTS[1]}.md`, taskFile(PARTS[1]!, { parent: "SPR-0-OLD-TASK", scope: "c.ts" }));
      } else {
        // подзадачи пишутся раньше главной: порядок файлов не должен мешать
        put(`${PARTS[2]}.md`, taskFile(PARTS[2]!, { parent: MAIN, scope: "web/theme-store.ts", depends: PARTS[1] }));
        put(`${PARTS[1]}.md`, taskFile(PARTS[1]!, { parent: MAIN, scope: "web/header.tsx", depends: PARTS[0] }));
        put(`${PARTS[0]}.md`, taskFile(PARTS[0]!, { parent: MAIN, scope: "web/theme.css" }));
        put(`${MAIN}.md`, taskFile(MAIN, { scope: "-" }));
        put("SUMMARY.md", "Добавил: подзадачи по файлам.\n");
        put("QUESTIONS.md", "Тёмная тема по умолчанию или светлая?\n");
      }
      yield { type: "text", text: "готово" };
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

type T = { after: (fn: () => void | Promise<void>) => void };

async function setup(t: T, opts: { before?: (db: ReturnType<typeof openDb>) => void } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-quick-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-25 10:00");
  opts.before?.(db);
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const jobs: EngineJob[] = [];
  const engines = { quick: quickAdapter(jobs), other: quickAdapter(jobs, "other") };
  const planner = createPlanner({ db, board, bus, engines, plansDir: path.join(root, "plans"), logsDir: path.join(root, "logs") });
  const app = Fastify();
  registerErrorHandler(app);
  registerPlans(app, { db, board, bus, planner });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `/api/projects/${p.id}`;
  const post = (url: string, payload?: unknown) =>
    app.inject({ method: "POST", url: base + url, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const get = (url: string) => app.inject({ method: "GET", url: base + url });
  const quick = async (payload: unknown) => {
    const res = await post("/plans/quick-task", payload);
    assert.equal(res.statusCode, 201, res.body);
    await planner.idle();
    return getPlan(db, PlanSchema.parse(res.json()).id)!;
  };
  return { db, pid: p.id, jobs, planner, app, post, get, quick };
}

test("текст в две строки → план task → утверждение → главная задача и 3 подзадачи с parent_id", async (t) => {
  const s = await setup(t);
  const res = await s.post("/plans/quick-task", { text: `  ${TEXT}  `, engine: "quick" });
  assert.equal(res.statusCode, 201, res.body);
  const created = PlanSchema.parse(res.json());
  assert.equal(created.kind, "task");
  assert.equal(created.status, "running");
  assert.equal(created.goal, TEXT);
  await s.planner.idle();

  // задание техлиду и папка плана
  assert.equal(s.jobs.length, 1);
  const job = s.jobs[0]!;
  assert.equal(job.role, "lead");
  assert.ok(job.prompt.includes(TEXT));
  assert.match(job.prompt, /Ровно ОДНУ главную задачу/);
  assert.match(fs.readFileSync(path.join(job.outDir!, "TEMPLATE.md"), "utf8"), /^parent:$/m);

  // «было → стало»
  const card = await s.get(`/plans/${created.id}`);
  assert.equal(card.statusCode, 200);
  const detail = PlanDetailSchema.parse(card.json());
  assert.equal(detail.status, "ready", detail.error);
  assert.equal(detail.error, "");
  assert.deepEqual(detail.file_errors, []);
  assert.match(detail.summary, /Добавил/);
  assert.match(detail.questions, /Тёмная тема/);
  assert.equal(detail.tasks_total, 4);
  assert.ok(detail.quick);
  assert.equal(detail.quick.text, TEXT);
  assert.equal(detail.quick.main?.id, MAIN);
  assert.equal(detail.quick.main?.status, "draft");
  assert.deepEqual(detail.quick.main?.children, { total: 3, done: 0 });
  assert.match(detail.quick.main!.body, new RegExp(`Текст задачи ${MAIN}`));
  assert.deepEqual(detail.quick.subtasks.map((x) => x.id), PARTS);
  for (const sub of detail.quick.subtasks) {
    assert.equal(sub.parent_id, MAIN);
    assert.equal(sub.plan_id, created.id);
    assert.match(sub.body, new RegExp(`Текст задачи ${sub.id}`));
  }
  assert.deepEqual(detail.issues.filter((i) => i.level === "error"), []);
  // ширина плана и критический путь отдаются в API
  assert.ok(detail.parallelism);
  assert.ok(detail.parallelism.width >= 1 && detail.parallelism.levels >= 1);
  const cp = detail.parallelism.critical_path!;
  assert.ok(cp >= 1);
  const word = cp % 10 === 1 && cp % 100 !== 11 ? "задача" : cp % 10 >= 2 && cp % 10 <= 4 && (cp % 100 < 12 || cp % 100 > 14) ? "задачи" : "задач";
  const mins = detail.parallelism.critical_minutes! > 0 ? ` (~${detail.parallelism.critical_minutes} мин)` : "";
  assert.equal(detail.parallelism.text, `параллельно: до ${detail.parallelism.width} ${detail.parallelism.width === 1 ? "задачи" : "задач"}, критический путь: ${cp} ${word}${mins}, уровней: ${detail.parallelism.levels}`);

  // оценки estimate_min задач доски доходят до критических минут в API: цепочка TOKENS → TOGGLE → SAVE_CHOICE
  updateTask(s.db, s.pid, PARTS[0]!, { estimate_min: 5 });
  updateTask(s.db, s.pid, PARTS[1]!, { estimate_min: 11 });
  updateTask(s.db, s.pid, PARTS[2]!, { estimate_min: 13 });
  const est = PlanDetailSchema.parse((await s.get(`/plans/${created.id}`)).json());
  assert.equal(est.parallelism!.critical_path, 3);
  assert.equal(est.parallelism!.critical_minutes, 29);
  assert.match(est.parallelism!.text, /критический путь: 3 задачи \(~29 мин\)/);

  // главная создана раньше подзадач: у неё события о каждой подзадаче
  const mainEvents = getTaskDetail(s.db, s.pid, MAIN)!.events.map((e) => e.text);
  for (const id of PARTS) assert.ok(mainEvents.some((e) => e.startsWith(`добавлена подзадача ${id}`)), id);

  // утверждение
  const ok = await s.post(`/plans/${created.id}/approve`);
  assert.equal(ok.statusCode, 200, ok.body);
  const approved = PlanApproveResultSchema.parse(ok.json());
  assert.equal(approved.plan.status, "approved");
  assert.deepEqual([...approved.published].sort(), [MAIN, ...PARTS].sort());
  assert.deepEqual(approved.left, []);
  const main = getTask(s.db, s.pid, MAIN)!;
  assert.equal(main.status, "new");
  assert.equal(main.parent_id, undefined);
  assert.deepEqual(main.children, { total: 3, done: 0 });
  const subs = listTasks(s.db, s.pid, { parent: MAIN });
  assert.deepEqual(subs.map((x) => x.id).sort(), [...PARTS].sort());
  for (const sub of subs) {
    assert.equal(sub.status, "new");
    assert.equal(sub.parent_id, MAIN);
  }
  // обычная карточка плана — тоже с quick
  const again = PlanDetailSchema.parse((await s.get(`/plans/${created.id}`)).json());
  assert.equal(again.quick?.main?.status, "new");
});

test("отклонение плана task: на доске ничего не остаётся", async (t) => {
  const s = await setup(t);
  const plan = await s.quick({ text: TEXT, engine: "quick" });
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(listTasks(s.db, s.pid).length, 4);
  const res = await s.post(`/plans/${plan.id}/discard`);
  assert.equal(res.statusCode, 200, res.body);
  const out = PlanDiscardResultSchema.parse(res.json());
  assert.equal(out.plan.status, "discarded");
  assert.deepEqual([...out.deleted].sort(), [MAIN, ...PARTS].sort());
  assert.deepEqual(listTasks(s.db, s.pid), []);
});

test("агент-техлид: первый по id — его движок, модель, инструкция роли и агента, запуск от его имени", async (t) => {
  const ids: number[] = [];
  const s = await setup(t, {
    before: (db) => {
      const techlead = getRoleByKey(db, "techlead")!;
      const backend = getRoleByKey(db, "backend")!;
      insertModel(db, { provider: "quick", model_id: "quick-big", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
      insertAgent(db, { name: "dev", role: "worker", engine: "other", allowed_commands: [], role_id: backend.id });
      ids.push(
        insertAgent(db, { name: "tl-first", role: "lead", engine: "quick", model: "quick-big", instruction: "Пиши подзадачи коротко.", allowed_commands: [], role_id: techlead.id }).id,
      );
      insertAgent(db, { name: "tl-second", role: "lead", engine: "other", instruction: "второй", allowed_commands: [], role_id: techlead.id });
    },
  });
  const plan = await s.quick({ text: TEXT });
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(plan.engine, "quick");
  assert.equal(plan.model, "quick-big");
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(run.agent, "tl-first");
  assert.equal(run.agent_id, ids[0]);
  assert.equal(run.role, "lead");
  assert.equal(run.engine, "quick");
  assert.equal(run.model, "quick-big");
  assert.match(run.model_reason ?? "", /агент tl-first/);
  const job = s.jobs[0]!;
  assert.equal(job.agent, "tl-first");
  assert.equal(job.model, "quick-big");
  assert.match(job.prompt, /ТВОЯ ИНСТРУКЦИЯ:\nТы техлид\./);
  assert.match(job.prompt, /Пиши подзадачи коротко\./);
  assert.ok(!job.prompt.includes("второй"));

  // движок передан явно — агент не берётся
  await s.post(`/plans/${plan.id}/discard`);
  const explicit = await s.quick({ text: TEXT, engine: "other" });
  assert.equal(explicit.engine, "other");
  const run2 = getRun(s.db, explicit.run_id!)!;
  assert.equal(run2.agent, "lead");
  assert.equal(run2.agent_id, undefined);
  assert.ok(!s.jobs[1]!.prompt.includes("ТВОЯ ИНСТРУКЦИЯ"));
});

test("нет агента-техлида — запуск как обычное планирование", async (t) => {
  const s = await setup(t);
  const plan = await s.quick({ text: TEXT });
  assert.equal(plan.status, "ready", plan.error);
  assert.ok(["quick", "other"].includes(plan.engine));
  assert.equal(getRun(s.db, plan.run_id!)!.agent, "lead");
});

test("ошибки плана: две главные задачи, чужой parent — failed с понятным текстом, на доске пусто", async (t) => {
  const s = await setup(t);
  const two = await s.quick({ text: "QUICK_TWO_MAINS", engine: "quick" });
  assert.equal(two.status, "failed");
  assert.match(two.error, /главная задача должна быть одна, а задач без parent 2/);
  assert.ok(!/lead не создал ни одной задачи/.test(two.error));
  assert.deepEqual(listTasks(s.db, s.pid), []);
  const twoDetail = PlanDetailSchema.parse((await s.get(`/plans/${two.id}`)).json());
  assert.deepEqual(twoDetail.quick, { text: "QUICK_TWO_MAINS", main: null, subtasks: [] });

  const foreign = await s.quick({ text: "QUICK_FOREIGN_PARENT", engine: "quick" });
  assert.equal(foreign.status, "failed");
  assert.match(foreign.error, new RegExp(`${PARTS[1]}: parent SPR-0-OLD-TASK — не главная задача; у подзадачи parent должен быть ${MAIN}`));
  assert.deepEqual(listTasks(s.db, s.pid), []);
});

test("ID главной задачи уже занят — подзадачи не заводятся, план failed", async (t) => {
  const s = await setup(t);
  const first = await s.quick({ text: TEXT, engine: "quick" });
  assert.equal(first.status, "ready", first.error);
  const second = await s.quick({ text: `${TEXT}\nЕщё раз.`, engine: "quick" });
  assert.equal(second.status, "failed");
  assert.match(second.error, new RegExp(`главная задача ${MAIN} не создана`));
  assert.ok(second.file_errors.some((e) => e.text === `ID ${MAIN} уже занят в проекте`));
  assert.ok(second.file_errors.some((e) => /главная задача .* не попала на доску/.test(e.text)));
  assert.equal(listTasks(s.db, s.pid).filter((x) => x.plan_id === second.id).length, 0);
});

test("POST quick-task: неверное тело — 400, чужой проект — 404, неизвестный движок — 400", async (t) => {
  const s = await setup(t);
  for (const body of [{}, { text: "   " }, { text: "x".repeat(5001) }, { text: "x", engine: "" }]) {
    const res = await s.post("/plans/quick-task", body);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  const bad = await s.post("/plans/quick-task", { text: "x", engine: "nope" });
  assert.equal(bad.statusCode, 400);
  const missing = await s.app.inject({ method: "POST", url: "/api/projects/999/plans/quick-task", payload: { text: "x" } });
  assert.equal(missing.statusCode, 404);
  const longest = await s.post("/plans/quick-task", { text: "x".repeat(5000), engine: "quick" });
  assert.equal(longest.statusCode, 201);
  await s.planner.idle();
});
