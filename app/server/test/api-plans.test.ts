import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  PlanApproveResultSchema,
  PlanDetailSchema,
  PlanDiscardResultSchema,
  PlanListItemSchema,
  PlanSchema,
  UpdateTaskSchema,
} from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createPlanner } from "../src/planning/planner.ts";
import { buildApp } from "../src/api/app.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerPlans } from "../src/api/plans.ts";
import Fastify from "fastify";
import { depsState } from "../src/core/rules.ts";

const TOKEN = "test-token";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const A = "SPR-900-FAKE-ADD_A";
const B = "SPR-900-FAKE-ADD_B";

type T = { after: (fn: () => void | Promise<void>) => void };

async function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-plans-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const mkProject = (name: string, dir: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: dir, check: "true", review: false }), "2026-11-25 10:00");
  const p = mkProject("demo", repo);
  const repo2 = path.join(root, "proj2");
  fs.mkdirSync(repo2);
  await gitOk(repo2, ["init", "-q", "-b", "main"]);
  const other = mkProject("other", repo2);

  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const engines = { fake: createFakeAdapter({ delayMs: 5 }) };
  const planner = createPlanner({ db, board, bus, engines, plansDir: path.join(root, "plans"), logsDir: path.join(root, "logs") });
  const app = Fastify();
  registerErrorHandler(app);
  registerPlans(app, { db, board, bus, planner });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `/api/projects/${p.id}`;
  const post = (url: string, payload?: unknown) => app.inject({ method: "POST", url: base + url, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const get = (url: string) => app.inject({ method: "GET", url: base + url });
  let readyN = 0;
  const ready = async () => {
    // одна цель не запускается дважды — каждому плану своя
    const res = await post("/plans", { goal: readyN++ === 0 ? "Сделать два файла" : `Сделать два файла ${readyN}` });
    assert.equal(res.statusCode, 201);
    await planner.idle();
    return PlanSchema.parse(res.json());
  };
  return { db, board, planner, app, pid: p.id, otherPid: other.id, base, post, get, ready };
}

test("создание → running; карточка ready: две задачи по зависимостям, без замечаний", async (t) => {
  const s = await setup(t);
  const res = await s.post("/plans", { goal: "Сделать два файла" });
  assert.equal(res.statusCode, 201);
  const created = PlanSchema.parse(res.json());
  assert.equal(created.status, "running");
  await s.planner.idle();

  const card = await s.get(`/plans/${created.id}`);
  assert.equal(card.statusCode, 200);
  const detail = PlanDetailSchema.parse(card.json());
  assert.equal(detail.status, "ready", detail.error);
  assert.deepEqual(detail.tasks.map((x) => x.id), [A, B]);
  assert.deepEqual(detail.issues, []);
  // lead не написал title: — название из первой фразы цели
  assert.equal(detail.title, "Сделать два файла");
  assert.equal(detail.tasks_total, 2);
  assert.equal(detail.tasks_draft, 2);
  assert.equal(detail.run?.role, "lead");
  assert.ok(detail.usage);
  // «было → стало» только у быстрой задачи
  assert.equal(detail.kind, "tasks");
  assert.ok(!("quick" in card.json()));
});

test("список: число задач и расход, новые сначала", async (t) => {
  const s = await setup(t);
  const first = await s.ready();
  const second = await s.ready();
  assert.ok(second.id > first.id);
  const res = await s.get("/plans");
  assert.equal(res.statusCode, 200);
  const list = PlanListItemSchema.array().parse(res.json());
  assert.equal(list.length, 2);
  assert.equal(list[0]!.id, second.id);
  // ID задач первого плана заняты — второй план без задач
  assert.equal(list[1]!.tasks_total, 2);
  assert.ok(list[1]!.usage);
  assert.equal(list[1]!.run?.id, first.run_id);
});

test("неверное тело — 400; три плана идут, четвёртый — 409 с номерами; stop → stopped", async (t) => {
  const s = await setup(t);
  for (const payload of [{}, { goal: "" }, { goal: 5 }]) {
    const bad = await s.post("/plans", payload);
    assert.equal(bad.statusCode, 400);
    assert.equal(ApiErrorSchema.parse(bad.json()).error, "bad_request");
  }
  const slow = [];
  for (let i = 0; i < 3; i++) {
    const res = await s.post("/plans", { goal: `FAKE_PLAN_SLOW ${i}` });
    assert.equal(res.statusCode, 201, res.body);
    slow.push(PlanSchema.parse(res.json()));
  }
  const again = await s.post("/plans", { goal: "ещё" });
  assert.equal(again.statusCode, 409);
  assert.match(
    ApiErrorSchema.parse(again.json()).message,
    new RegExp(`в проекте уже идут 3 плана \\(№${slow[0]!.id}, №${slow[1]!.id}, №${slow[2]!.id}\\)`),
  );

  const stopped = await s.post(`/plans/${slow[0]!.id}/stop`);
  assert.equal(stopped.statusCode, 200);
  assert.equal(PlanSchema.parse(stopped.json()).status, "stopped");
  assert.equal((await s.post(`/plans/${slow[0]!.id}/stop`)).statusCode, 409);
  // место освободилось — новый план запускается
  assert.equal((await s.post("/plans", { goal: "FAKE_PLAN_SLOW 3" })).statusCode, 201);
});

test("approve: задачи в new, план approved, повторно — 409", async (t) => {
  const s = await setup(t);
  const plan = await s.ready();
  const res = await s.post(`/plans/${plan.id}/approve`);
  assert.equal(res.statusCode, 200);
  const out = PlanApproveResultSchema.parse(res.json());
  assert.equal(out.plan.status, "approved");
  assert.deepEqual(out.published, [A, B]);
  assert.deepEqual(out.left, []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.equal(getTask(s.db, s.pid, B)!.status, "new");
  const again = await s.post(`/plans/${plan.id}/approve`);
  assert.equal(again.statusCode, 409);
  assert.equal(ApiErrorSchema.parse(again.json()).error, "conflict");
});

test("approve: черновик без scope остаётся, после правки второй approve доводит до approved", async (t) => {
  const s = await setup(t);
  const plan = await s.ready();
  s.board.update(s.pid, A, UpdateTaskSchema.parse({ scope: [] }));

  const detail = PlanDetailSchema.parse((await s.get(`/plans/${plan.id}`)).json());
  assert.ok(detail.issues.some((i) => i.kind === "no_scope" && i.level === "error" && i.task_ids.includes(A)));

  const first = PlanApproveResultSchema.parse((await s.post(`/plans/${plan.id}/approve`)).json());
  assert.equal(first.plan.status, "ready");
  assert.deepEqual(first.published, [B]);
  assert.equal(first.left.length, 1);
  assert.equal(first.left[0]!.id, A);
  assert.match(first.left[0]!.text, /scope/);
  assert.equal(getTask(s.db, s.pid, A)!.status, "draft");
  assert.equal(getTask(s.db, s.pid, B)!.status, "new");

  s.board.update(s.pid, A, UpdateTaskSchema.parse({ scope: ["src/a/"] }));
  const second = PlanApproveResultSchema.parse((await s.post(`/plans/${plan.id}/approve`)).json());
  assert.equal(second.plan.status, "approved");
  assert.deepEqual(second.published, [A]);
  assert.deepEqual(second.left, []);
});

test("discard: удаляет черновики, опубликованные остаются; идущий — 409", async (t) => {
  const s = await setup(t);
  const slow = PlanSchema.parse((await s.post("/plans", { goal: "FAKE_PLAN_SLOW" })).json());
  const busy = await s.post(`/plans/${slow.id}/discard`);
  assert.equal(busy.statusCode, 409);
  assert.match(ApiErrorSchema.parse(busy.json()).message, /сначала остановите планирование/);
  await s.post(`/plans/${slow.id}/stop`);

  const plan = await s.ready();
  s.board.update(s.pid, A, UpdateTaskSchema.parse({ scope: [] }));
  await s.post(`/plans/${plan.id}/approve`); // B опубликована, A остаётся черновиком
  const res = await s.post(`/plans/${plan.id}/discard`);
  assert.equal(res.statusCode, 200);
  const out = PlanDiscardResultSchema.parse(res.json());
  assert.equal(out.plan.status, "discarded");
  assert.deepEqual(out.deleted, [A]);
  assert.deepEqual(listTasks(s.db, s.pid).map((x) => x.id), [B]);
  assert.equal((await s.post(`/plans/${plan.id}/discard`)).statusCode, 409);

  const stoppedPlan = PlanSchema.parse((await s.post("/plans", { goal: "FAKE_PLAN_SLOW" })).json());
  await s.post(`/plans/${stoppedPlan.id}/stop`);
  const ok = await s.post(`/plans/${stoppedPlan.id}/discard`);
  assert.equal(ok.statusCode, 200);
  assert.equal(PlanDiscardResultSchema.parse(ok.json()).plan.status, "discarded");
});

test("чужой проект, неизвестный и нечисловой номер — 404", async (t) => {
  const s = await setup(t);
  const plan = await s.ready();
  const foreign = `/api/projects/${s.otherPid}/plans/${plan.id}`;
  for (const [method, url] of [
    ["GET", foreign],
    ["POST", foreign + "/approve"],
    ["POST", foreign + "/discard"],
    ["POST", foreign + "/stop"],
    ["GET", `${s.base}/plans/9999`],
    ["GET", `${s.base}/plans/abc`],
    ["POST", `${s.base}/plans/abc/approve`],
    ["GET", "/api/projects/9999/plans"],
    ["POST", "/api/projects/9999/plans"],
  ] as const) {
    const res = await s.app.inject({ method, url, ...(method === "POST" ? { payload: { goal: "x" } } : {}) });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "not_found");
  }
  // у чужого проекта планов нет
  const list = await s.app.inject({ method: "GET", url: `/api/projects/${s.otherPid}/plans` });
  assert.deepEqual(list.json(), []);
});

test("buildApp: токен обязателен; без plansDir запуск и stop — 409; с plansDir работает", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-plans-app-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const build = (plansDir?: string) => {
    const db = openDb(":memory:");
    const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-25 10:00");
    const app = buildApp({
      db,
      token: TOKEN,
      version: "test",
      engines: { fake: createFakeAdapter({ delayMs: 5 }) },
      pollMs: 20,
      ...(plansDir ? { plansDir } : {}),
      afterClose: () => db.close(),
    });
    return { app, url: `/api/projects/${p.id}/plans` };
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const off = build();
  t.after(() => off.app.close());
  assert.equal((await off.app.inject({ method: "GET", url: off.url })).statusCode, 401);
  const noPlanner = await off.app.inject({ method: "POST", url: off.url, headers: AUTH, payload: { goal: "x" } });
  assert.equal(noPlanner.statusCode, 409);
  assert.match(ApiErrorSchema.parse(noPlanner.json()).message, /планирование не настроено: не задана папка планов/);
  const list = await off.app.inject({ method: "GET", url: off.url, headers: AUTH });
  assert.deepEqual(list.json(), []);

  const on = build(path.join(root, "plans"));
  const res = await on.app.inject({ method: "POST", url: on.url, headers: AUTH, payload: { goal: "FAKE_PLAN_SLOW" } });
  assert.equal(res.statusCode, 201);
  const plan = PlanSchema.parse(res.json());
  assert.equal(plan.status, "running");
  const stop = await off.app.inject({ method: "POST", url: `${off.url}/1/stop`, headers: AUTH });
  assert.equal(stop.statusCode, 404);
  // закрытие сервиса завершает идущее планирование до закрытия базы
  await on.app.close();
});

// автосвязи на SHARED-контракт при утверждении

function addDrafts(s: Awaited<ReturnType<typeof setup>>, planId: number, extra: Record<string, { depends_on?: string[]; parent?: string }> = {}) {
  const mk = (id: string, parent?: string, depends_on: string[] = []) =>
    s.board.create(
      s.pid,
      { id, title: id, priority: "P2", draft: true, scope: [`x/${id}`], depends_on, ...(parent ? { parent_id: parent } : {}), body: "## Цель\nц\n\n## Критерии готовности\n- [ ] ок\n" },
      { planId },
    );
  const E = "SPR-900-EPIC-ROOT";
  mk(E);
  mk("SPR-900-SHARED-CONTRACT", E);
  mk("SPR-900-WEB-PAGE", E, extra["web"]?.depends_on);
  mk("SPR-900-SERVER-API", E, extra["server"]?.depends_on);
  mk("SPR-900-SHARED-OTHER", E);
  return E;
}

test("approve: WEB/SERVER получают SHARED эпика, предпросмотр совпадает, depsState ждёт контракт", async (t) => {
  const s = await setup(t);
  const plan = await s.ready();
  addDrafts(s, plan.id, { server: { depends_on: ["SPR-900-SHARED-OTHER"] } });
  const want = ["SPR-900-SHARED-CONTRACT", "SPR-900-SHARED-OTHER"];

  const preview = PlanDetailSchema.parse((await s.get(`/plans/${plan.id}`)).json());
  assert.deepEqual(preview.tasks.find((x) => x.id === "SPR-900-WEB-PAGE")!.depends_on, want);
  assert.deepEqual(preview.tasks.find((x) => x.id === "SPR-900-SERVER-API")!.depends_on, ["SPR-900-SHARED-OTHER", "SPR-900-SHARED-CONTRACT"]);
  // GET ничего не записывает
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-WEB-PAGE")!.depends_on, []);
  const pre = preview.parallelism;

  const res = PlanApproveResultSchema.parse((await s.post(`/plans/${plan.id}/approve`)).json());
  assert.equal(res.plan.status, "approved");
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-WEB-PAGE")!.depends_on, want);
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-SERVER-API")!.depends_on, ["SPR-900-SHARED-OTHER", "SPR-900-SHARED-CONTRACT"]);
  // корень и SHARED без связей; чужие задачи плана (FAKE) не тронуты
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-SHARED-CONTRACT")!.depends_on, []);
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-EPIC-ROOT")!.depends_on, []);
  assert.deepEqual(getTask(s.db, s.pid, A)!.depends_on, []);
  assert.ok(pre);

  const all = listTasks(s.db, s.pid);
  const web = all.find((x) => x.id === "SPR-900-WEB-PAGE")!;
  assert.deepEqual(depsState(web, all).waiting, want);
  assert.equal(web.status, "new");
});

test("approve: цикл от автосвязи — ошибка, затронутые не публикуются, явная обратная связь остаётся", async (t) => {
  const s = await setup(t);
  const plan = await s.ready();
  addDrafts(s, plan.id);
  // явная обратная связь: контракт ждёт сайт
  s.board.update(s.pid, "SPR-900-SHARED-CONTRACT", UpdateTaskSchema.parse({ depends_on: ["SPR-900-WEB-PAGE"] }));

  const detail = PlanDetailSchema.parse((await s.get(`/plans/${plan.id}`)).json());
  assert.ok(detail.issues.some((i) => i.kind === "cycle" && i.task_ids.includes("SPR-900-WEB-PAGE")));

  const res = PlanApproveResultSchema.parse((await s.post(`/plans/${plan.id}/approve`)).json());
  assert.equal(res.plan.status, "ready");
  for (const id of ["SPR-900-WEB-PAGE", "SPR-900-SHARED-CONTRACT"]) {
    assert.ok(res.left.some((l) => l.id === id), id);
    assert.equal(getTask(s.db, s.pid, id)!.status, "draft");
  }
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-SHARED-CONTRACT")!.depends_on, ["SPR-900-WEB-PAGE"]);
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-WEB-PAGE")!.depends_on, []);
  // не затронутая циклом задача уходит
  assert.equal(getTask(s.db, s.pid, "SPR-900-SERVER-API")!.status, "new");
  assert.ok(getTask(s.db, s.pid, "SPR-900-SERVER-API")!.depends_on.includes("SPR-900-SHARED-OTHER"));
});

test("approve: частичное и повторное — опубликованное не переписывается, связи без дублей", async (t) => {
  const s = await setup(t);
  const plan = await s.ready();
  addDrafts(s, plan.id);
  // SHARED-CONTRACT без критериев → остаётся черновиком, WEB уходит с ожиданием его
  s.board.update(s.pid, "SPR-900-SHARED-CONTRACT", UpdateTaskSchema.parse({ scope: [] }));
  const first = PlanApproveResultSchema.parse((await s.post(`/plans/${plan.id}/approve`)).json());
  assert.deepEqual(first.left.map((l) => l.id), ["SPR-900-SHARED-CONTRACT"]);
  const webDeps = getTask(s.db, s.pid, "SPR-900-WEB-PAGE")!.depends_on;
  assert.deepEqual(webDeps, ["SPR-900-SHARED-CONTRACT", "SPR-900-SHARED-OTHER"]);
  s.board.update(s.pid, "SPR-900-SHARED-CONTRACT", UpdateTaskSchema.parse({ scope: ["x/c"] }));
  const second = PlanApproveResultSchema.parse((await s.post(`/plans/${plan.id}/approve`)).json());
  assert.equal(second.plan.status, "approved");
  assert.deepEqual(getTask(s.db, s.pid, "SPR-900-WEB-PAGE")!.depends_on, webDeps);
});
