import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreatePlanSchema, CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertModel } from "../src/db/agents.ts";
import { getPlan, insertPlan, updatePlan } from "../src/db/plans.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { setProjectRouting } from "../src/db/routing.ts";
import { getRun, getUsage, insertRun, listRuns } from "../src/db/runs.ts";
import { listPlanTasks, listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { RESTARTED, createPlanner, flatPlanError } from "../src/planning/planner.ts";
import { runLogPath } from "../src/runner/worker.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

async function setup(t: T, opts: { engines?: Record<string, EngineAdapter>; before?: (db: ReturnType<typeof openDb>, pid: number) => void } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-planner-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-25 10:00");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const board = createBoard({ db, bus });
  const plansDir = path.join(root, "plans");
  const logsDir = path.join(root, "logs");
  opts.before?.(db, p.id);
  const engines = opts.engines ?? { fake: createFakeAdapter({ delayMs: 5 }) };
  const planner = createPlanner({ db, board, bus, engines, plansDir, logsDir });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, pid: p.id, repo, bus, board, planner, events, plansDir, logsDir };
}

const goal = (g: string, extra: Record<string, unknown> = {}) => CreatePlanSchema.parse({ goal: g, ...extra });

async function rejects(p: Promise<unknown>, code: string, re?: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof BoardError, String(e));
    assert.equal(e.code, code);
    if (re) assert.match(e.message, re);
    return true;
  });
}

test("обычный план: ready, черновики, запуск lead с расходом, лог и события", async (t) => {
  const s = await setup(t);
  const before = (await gitOk(s.repo, ["status", "--porcelain"])).stdout;
  const started = await s.planner.start(s.pid, goal("Сделать два файла"));
  assert.equal(started.status, "running");
  assert.ok(started.run_id);
  const dir = s.planner.planDir(started.id);
  assert.equal(dir, path.join(s.plansDir, String(started.id)));
  assert.ok(fs.existsSync(path.join(dir, "BOARD.md")));
  assert.match(fs.readFileSync(path.join(dir, "TEMPLATE.md"), "utf8"), /SPR-1-AREA-VERB_OBJECT/);

  await s.planner.idle();
  const plan = getPlan(s.db, started.id)!;
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(plan.error, "");
  assert.deepEqual(plan.file_errors, []);
  assert.match(plan.summary, /Предложено задач: 2/);
  assert.match(plan.questions, /fake-a\.txt/);

  const drafts = listPlanTasks(s.db, s.pid, plan.id);
  assert.deepEqual(drafts.map((d) => d.id).sort(), ["SPR-900-FAKE-ADD_A", "SPR-900-FAKE-ADD_B"]);
  for (const d of drafts) {
    assert.equal(d.status, "draft");
    assert.equal(d.plan_id, plan.id);
  }

  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(run.role, "lead");
  assert.equal(run.task_id, null);
  assert.equal(run.agent, "lead");
  assert.equal(run.status, "ok");
  assert.equal(run.complexity, undefined);
  assert.ok(getUsage(s.db, run.id));

  const log = fs.readFileSync(runLogPath(s.logsDir, run.id), "utf8");
  assert.match(log, / start lead · план №/);
  assert.match(log, / end ok, код 0/);

  const types = new Set(s.events.map((e) => e.type));
  for (const ty of ["run.started", "run.event", "run.finished", "plan.changed"]) assert.ok(types.has(ty as ServerEvent["type"]), ty);
  const last = s.events.filter((e) => e.type === "plan.changed").at(-1);
  assert.ok(last && last.type === "plan.changed" && last.plan.status === "ready");
  for (const e of s.events) if (e.type === "run.event") assert.equal(e.task_id, null);

  const after = (await gitOk(s.repo, ["status", "--porcelain"])).stdout;
  assert.equal(after, before);
});

test("три плана идут одновременно; четвёртый — conflict с номерами идущих; другой проект независим; stop → stopped", async (t) => {
  const s = await setup(t);
  const a = await s.planner.start(s.pid, goal("FAKE_PLAN_SLOW a"));
  const b = await s.planner.start(s.pid, goal("FAKE_PLAN_SLOW b"));
  const c = await s.planner.start(s.pid, goal("FAKE_PLAN_SLOW c"));
  assert.deepEqual([a.status, b.status, c.status], ["running", "running", "running"]);
  await rejects(
    s.planner.start(s.pid, goal("ещё")),
    "conflict",
    new RegExp(`в проекте уже идут 3 плана \\(№${a.id}, №${b.id}, №${c.id}\\)`),
  );

  // другой проект запускается независимо от трёх идущих
  const repo2 = path.join(path.dirname(s.repo), "proj2");
  fs.mkdirSync(repo2);
  await gitOk(repo2, ["init", "-q", "-b", "main"]);
  const p2 = insertProject(s.db, CreateProjectSchema.parse({ name: "other", path: repo2, check: "true", review: false }), "2026-11-25 10:00");
  const other = await s.planner.start(p2.id, goal("FAKE_PLAN_SLOW"));
  assert.equal(other.status, "running");

  await rejects(s.planner.stop(s.pid, 9999), "not_found");
  await rejects(s.planner.stop(s.pid + 1, a.id), "not_found");

  const stopped = await s.planner.stop(s.pid, a.id);
  assert.equal(stopped.status, "stopped");
  assert.equal(getRun(s.db, stopped.run_id!)!.status, "stopped");
  assert.equal(listTasks(s.db, s.pid).length, 0);
  await rejects(s.planner.stop(s.pid, a.id), "conflict");
  // место освободилось — четвёртый план запускается
  const d = await s.planner.start(s.pid, goal("FAKE_PLAN_SLOW d"));
  assert.equal(d.status, "running");
});

test("упавший движок и пустой результат — failed", async (t) => {
  const s = await setup(t);
  const crash = await s.planner.start(s.pid, goal("FAKE_PLAN_CRASH"));
  await s.planner.idle();
  const c = getPlan(s.db, crash.id)!;
  assert.equal(c.status, "failed");
  assert.match(c.error, /движок упал/);
  assert.equal(getRun(s.db, c.run_id!)!.status, "error");

  const empty = await s.planner.start(s.pid, goal("FAKE_PLAN_EMPTY"));
  await s.planner.idle();
  const e = getPlan(s.db, empty.id)!;
  assert.equal(e.status, "failed");
  assert.match(e.error, /lead не создал ни одной задачи/);
  assert.match(e.summary, /Предложено задач: 0/);
  assert.equal(listTasks(s.db, s.pid).length, 0);
});

test("повторный план: оба ID заняты — failed и две записи в file_errors", async (t) => {
  const s = await setup(t);
  await s.planner.start(s.pid, goal("первый"));
  await s.planner.idle();
  const second = await s.planner.start(s.pid, goal("второй"));
  await s.planner.idle();
  const p = getPlan(s.db, second.id)!;
  assert.equal(p.status, "failed");
  assert.equal(p.file_errors.length, 2);
  for (const fe of p.file_errors) assert.match(fe.text, /ID SPR-900-FAKE-ADD_[AB] уже занят в проекте/);
  assert.equal(listPlanTasks(s.db, s.pid, p.id).length, 0);
});

test("flatPlanError: несколько задач без родителя — ошибка; родитель с подзадачами и одиночная задача — можно", () => {
  assert.equal(flatPlanError([]), null);
  assert.equal(flatPlanError([{ id: "SPR-1-A-ONE" }]), null);
  // большая задача и подзадачи; подзадача к родителю с доски; ещё одна одиночная задача рядом — можно
  assert.equal(
    flatPlanError([
      { id: "SPR-1-A-EPIC" },
      { id: "SPR-1-A-X", parent_id: "SPR-1-A-EPIC" },
      { id: "SPR-1-A-Y", parent_id: "SPR-1-A-EPIC" },
      { id: "SPR-1-A-Z", parent_id: "SPR-0-A-OLD_EPIC" },
      { id: "SPR-1-A-SOLO" },
    ]),
    null,
  );
  const err = flatPlanError([{ id: "SPR-1-A-TWO" }, { id: "SPR-1-A-ONE" }, { id: "SPR-1-A-KID", parent_id: "SPR-0-A-OLD" }]);
  assert.match(err ?? "", /^план — плоский список: 2 задач без родителя и без подзадач \(SPR-1-A-ONE, SPR-1-A-TWO\)/);
  assert.match(err ?? "", /родитель без поля parent — и её подзадачи с полем parent: <ID родителя>/);
});

test("режим цепочки: план lead из нескольких задач без родителя отклонён с понятным текстом, черновиков нет", async (t) => {
  const s = await setup(t, { before: (db, pid) => updateProject(db, pid, { chain_mode: true }) });
  const started = await s.planner.start(s.pid, goal("Сделать два файла"));
  // образец задачи — со строкой parent, задание — с правилом большой задачи
  const dir = s.planner.planDir(started.id);
  assert.match(fs.readFileSync(path.join(dir, "TEMPLATE.md"), "utf8"), /^parent:$/m);
  await s.planner.idle();
  const p = getPlan(s.db, started.id)!;
  assert.equal(p.status, "failed");
  assert.match(p.error, /план — плоский список: 2 задач без родителя и без подзадач \(SPR-900-FAKE-ADD_A, SPR-900-FAKE-ADD_B\)/);
  assert.equal(listPlanTasks(s.db, s.pid, p.id).length, 0);
  assert.equal(listTasks(s.db, s.pid).length, 0);
});

const GOOD = [
  "---",
  "id: SPR-7-SERVER-ADD_GOOD",
  "title: Хорошая",
  "priority: P1",
  "scope: a.ts",
  "---",
  "",
  "# SPR-7-SERVER-ADD_GOOD — Хорошая",
  "",
  "## Цель",
  "Сделать.",
  "",
  "## Критерии готовности",
  "- [ ] готово",
  "",
].join("\n");

function customLead(status: "ok" | "max_turns" = "ok"): EngineAdapter {
  return {
    name: "custom",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      fs.writeFileSync(path.join(job.outDir!, "SPR-7-SERVER-ADD_GOOD.md"), GOOD);
      fs.writeFileSync(path.join(job.outDir!, "BROKEN.md"), "просто текст без шапки\n");
      const answer = await job.session.note("можно?");
      assert.equal(answer.ok, false);
      yield { type: "usage", status, turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

test("свой адаптер: верный и кривой файл — ready с записью в file_errors", async (t) => {
  const s = await setup(t, { engines: { custom: customLead() } });
  const p0 = await s.planner.start(s.pid, goal("цель"));
  await s.planner.idle();
  const p = getPlan(s.db, p0.id)!;
  assert.equal(p.status, "ready");
  assert.equal(p.file_errors.length, 1);
  assert.equal(p.file_errors[0]!.file, "BROKEN.md");
  assert.deepEqual(listPlanTasks(s.db, s.pid, p.id).map((x) => x.id), ["SPR-7-SERVER-ADD_GOOD"]);
});

test("расход не ok — ready с предупреждением", async (t) => {
  const s = await setup(t, { engines: { custom: customLead("max_turns") } });
  const p0 = await s.planner.start(s.pid, goal("цель"));
  await s.planner.idle();
  const p = getPlan(s.db, p0.id)!;
  assert.equal(p.status, "ready");
  assert.match(p.error, /lead остановился раньше времени \(max_turns\) — план может быть неполным/);
});

test("lead изменил репозиторий — предупреждение в error", async (t) => {
  const dirty: EngineAdapter = {
    name: "dirty",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      fs.writeFileSync(path.join(job.cwd, "oops.txt"), "x\n");
      fs.writeFileSync(path.join(job.outDir!, "SPR-7-SERVER-ADD_GOOD.md"), GOOD);
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
  const s = await setup(t, { engines: { dirty } });
  const p0 = await s.planner.start(s.pid, goal("цель"));
  await s.planner.idle();
  const p = getPlan(s.db, p0.id)!;
  assert.equal(p.status, "ready");
  assert.match(p.error, /lead изменил файлы репозитория: .*oops\.txt/);
});

test("адаптер бросил исключение — failed, запуск закрыт", async (t) => {
  const boom: EngineAdapter = {
    name: "boom",
    async *run(): AsyncIterable<EngineEvent> {
      throw new Error("взрыв");
    },
  };
  const s = await setup(t, { engines: { boom } });
  const p0 = await s.planner.start(s.pid, goal("цель"));
  await s.planner.idle();
  const p = getPlan(s.db, p0.id)!;
  assert.equal(p.status, "failed");
  assert.match(p.error, /взрыв/);
  assert.equal(getRun(s.db, p.run_id!)!.status, "error");
});

test("проект: нет — not_found, отключён — conflict", async (t) => {
  const s = await setup(t);
  await rejects(s.planner.start(s.pid + 100, goal("x")), "not_found");
  updateProject(s.db, s.pid, { archived: true });
  await rejects(s.planner.start(s.pid, goal("x")), "conflict");
});

test("выбор модели: из запроса, по правилу «сложная», по умолчанию; неизвестные — bad_request", async (t) => {
  const s = await setup(t, { engines: { fake: createFakeAdapter({ delayMs: 5 }) } });

  // по умолчанию: общее правило — для claude, его нет в сервисе → первый доступный, модель движка по умолчанию
  const d = await s.planner.start(s.pid, goal("по умолчанию"));
  await s.planner.idle();
  assert.equal(d.engine, "fake");
  assert.equal(d.model, undefined);
  const dr = getRun(s.db, d.run_id!)!;
  assert.equal(dr.model_source, "engine_default");
  assert.equal(dr.model, undefined);

  // правило проекта «сложная»
  setProjectRouting(s.db, s.pid, { rules: { easy: null, normal: null, hard: { engine: "fake", model: "fake-hard" } }, escalate_after: null });
  const r = await s.planner.start(s.pid, goal("FAKE_PLAN_EMPTY"));
  await s.planner.idle();
  assert.equal(r.engine, "fake");
  assert.equal(r.model, "fake-hard");
  const rr = getRun(s.db, r.run_id!)!;
  assert.equal(rr.model_source, "project_rule");
  assert.equal(rr.complexity, "hard");
  assert.equal(rr.model, "fake-hard");

  // модель из запроса — по каталогу
  await rejects(s.planner.start(s.pid, goal("x", { model: "nope" })), "bad_request");
  await rejects(s.planner.start(s.pid, goal("x", { engine: "nope" })), "bad_request");
  insertModel(s.db, { provider: "fake", model_id: "fake-big", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  insertModel(s.db, { provider: "fake", model_id: "fake-key", connection: "api_key", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  await rejects(s.planner.start(s.pid, goal("x", { model: "fake-key" })), "bad_request", /модель fake-key — по ключу API: только на движке claude-api/);
  const q = await s.planner.start(s.pid, goal("FAKE_PLAN_EMPTY", { engine: "fake", model: "fake-big", max_turns: 30 }));
  await s.planner.idle();
  assert.equal(q.model, "fake-big");
  assert.equal(q.max_turns, 30);
  const qr = getRun(s.db, q.run_id!)!;
  assert.equal(qr.model, "fake-big");
  assert.equal(qr.model_reason, "модель из запроса: fake-big");
  assert.equal(d.max_turns, 120);
});

test("движок по правилу «сложная», если он есть в сервисе", async (t) => {
  const fake = createFakeAdapter({ delayMs: 5 });
  const s = await setup(t, {
    engines: { claude: fake, other: fake },
    before: (db, pid) => setProjectRouting(db, pid, { rules: { easy: null, normal: null, hard: { engine: "other", model: "o-1" } }, escalate_after: null }),
  });
  const p = await s.planner.start(s.pid, goal("FAKE_PLAN_EMPTY"));
  await s.planner.idle();
  assert.equal(p.engine, "other");
  assert.equal(p.model, "o-1");
});

test("восстановление: план running до createPlanner → failed, его запуск закрыт", async (t) => {
  let planId = 0;
  let runId = 0;
  const s = await setup(t, {
    before: (db, pid) => {
      const plan = insertPlan(db, { project_id: pid, goal: "старый", engine: "fake", max_turns: 120, created: "2026-11-25 10:00:00" });
      const run = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine: "fake", started: "2026-11-25 10:00:00" });
      updatePlan(db, plan.id, { run_id: run.id, updated: "2026-11-25 10:00:00" });
      planId = plan.id;
      runId = run.id;
    },
  });
  const p = getPlan(s.db, planId)!;
  assert.equal(p.status, "failed");
  assert.equal(p.error, RESTARTED);
  assert.equal(getRun(s.db, runId)!.status, "error");
  // новый план после восстановления запускается
  const n = await s.planner.start(s.pid, goal("FAKE_PLAN_EMPTY"));
  await s.planner.idle();
  assert.equal(getPlan(s.db, n.id)!.status, "failed");
});
