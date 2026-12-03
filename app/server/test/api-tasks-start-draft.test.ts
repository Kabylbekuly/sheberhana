import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, CreateTaskSchema, StartTaskResultSchema } from "@sheberhana/shared";
import type { Runner, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan } from "../src/db/plans.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { createAutoStart } from "../src/runner/autostart.ts";

const live = new Set<{ dispose(): void }>();
afterEach(() => {
  for (const a of live) a.dispose();
  live.clear();
});

const A = "SPR-1-SERVER-ALPHA";
const B = "SPR-1-SERVER-BETA";

function setup(maxRunners = 5) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/sheber-start-draft-test" }), "2026-12-03 10:00");
  db.prepare("UPDATE projects SET max_runners = ? WHERE id = ?").run(maxRunners, p.id);
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const runners: Runner[] = [];
  const calls: { only: (t: Task) => boolean }[] = [];
  const pool = {
    onKick: () => () => {},
    kickProject: () => {},
    list: (pid: number) => runners.filter((r) => r.project_id === pid),
    startOnly(pid: number, req: { only: (t: Task) => boolean }) {
      calls.push({ only: req.only });
      const name = `auto-${calls.length}`;
      runners.push({ project_id: pid, name, task_id: null, alive: true, idle: false, since: "2026-12-03 10:00:00" });
      return { name, finished: Promise.resolve("") };
    },
  };
  const auto = createAutoStart({ db, bus, board, pool });
  live.add(auto);
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board, autoStart: auto });
  const make = (id: string, scope: string[], extra: Record<string, unknown> = {}) =>
    board.create(p.id, CreateTaskSchema.parse({ id, title: "Задача", scope, ...extra }));
  const url = (id: string) => `/api/projects/${p.id}/tasks/${id}/start`;
  return { db, pid: p.id, app, make, url, calls, runners };
}

test("start с release: черновик выпущен в new и запущен", async () => {
  const s = setup();
  s.make(A, ["src/a.ts"], { draft: true });
  const res = await s.app.inject({ method: "POST", url: s.url(A), payload: { release: true } });
  assert.equal(res.statusCode, 200, res.body);
  const body = StartTaskResultSchema.parse(res.json());
  assert.equal(body.runner, "auto-1");
  assert.equal(body.task.status, "new");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.only({ id: A } as Task), true);
  const events = getTaskDetail(s.db, s.pid, A)!.events;
  assert.ok(events.some((e) => e.text.startsWith("черновик снят")), JSON.stringify(events.map((e) => e.text)));
  await s.app.close();
});

test("start с release для задачи не из черновиков: как обычный запуск", async () => {
  const s = setup();
  s.make(A, ["src/a.ts"]);
  const res = await s.app.inject({ method: "POST", url: s.url(A), payload: { release: true } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(s.calls.length, 1);
  await s.app.close();
});

test("start без release и без тела: черновик отклонён прежней причиной, остаётся черновиком", async () => {
  const s = setup();
  s.make(A, ["src/a.ts"], { draft: true });
  for (const payload of [undefined, {}, { release: false }]) {
    const res = await s.app.inject({ method: "POST", url: s.url(A), ...(payload ? { payload } : {}) });
    assert.equal(res.statusCode, 409, res.body);
    assert.match(ApiErrorSchema.parse(res.json()).message, /черновик/);
  }
  assert.equal(getTask(s.db, s.pid, A)!.status, "draft");
  assert.equal(s.calls.length, 0);
  await s.app.close();
});

test("start с release: неверное тело — 400", async () => {
  const s = setup();
  s.make(A, ["src/a.ts"], { draft: true });
  const res = await s.app.inject({ method: "POST", url: s.url(A), payload: { release: "да" } });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(getTask(s.db, s.pid, A)!.status, "draft");
  await s.app.close();
});

test("start с release: черновик неутверждённого плана — 409, остаётся черновиком", async () => {
  const s = setup();
  s.make(A, ["src/a.ts"], { draft: true });
  const plan = insertPlan(s.db, { project_id: s.pid, goal: "цель", engine: "claude", max_turns: 5, created: "2026-12-03 10:00:00" });
  s.db.prepare("UPDATE tasks SET plan_id = ? WHERE project_id = ? AND id = ?").run(plan.id, s.pid, A);
  for (const status of ["running", "ready", "discarded"]) {
    s.db.prepare("UPDATE plans SET status = ? WHERE id = ?").run(status, plan.id);
    const res = await s.app.inject({ method: "POST", url: s.url(A), payload: { release: true } });
    assert.equal(res.statusCode, 409, `${status}: ${res.body}`);
    assert.match(ApiErrorSchema.parse(res.json()).message, /не утверждён/);
    assert.equal(getTask(s.db, s.pid, A)!.status, "draft");
  }
  assert.equal(s.calls.length, 0);

  // утверждённый план: оставшийся черновик выпускается
  s.db.prepare("UPDATE plans SET status = 'approved' WHERE id = ?").run(plan.id);
  const ok = await s.app.inject({ method: "POST", url: s.url(A), payload: { release: true } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(s.calls.length, 1);
  await s.app.close();
});

test("start с release: выпуск прошёл, запуск отказал — 409 с причиной, задача осталась в new", async () => {
  const s = setup();
  s.make(A, ["src/a.ts"], { draft: true });
  s.make(B, ["src/b.ts"], { draft: true, depends_on: [A] });
  const res = await s.app.inject({ method: "POST", url: s.url(B), payload: { release: true } });
  assert.equal(res.statusCode, 409, res.body);
  const err = ApiErrorSchema.parse(res.json());
  assert.match(err.message, /выпущена в очередь, но не запущена/);
  assert.match(err.message, /ждёт/);
  assert.equal(getTask(s.db, s.pid, B)!.status, "new", "выпуск не откатывается");
  assert.equal(s.calls.length, 0);

  // предел исполнителей
  const small = setup(1);
  small.runners.push({ project_id: small.pid, name: "dev-1", task_id: null, alive: true, idle: true, since: "x" });
  small.make(A, ["src/a.ts"], { draft: true });
  const r2 = await small.app.inject({ method: "POST", url: small.url(A), payload: { release: true } });
  assert.equal(r2.statusCode, 409, r2.body);
  assert.match(ApiErrorSchema.parse(r2.json()).message, /исполнителей уже 1 из 1/);
  assert.equal(getTask(small.db, small.pid, A)!.status, "new");
  await s.app.close();
  await small.app.close();
});
