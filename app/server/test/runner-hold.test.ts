import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, CreateTaskSchema, TaskSchema } from "@sheberhana/shared";
import type { EngineEvent, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob, EngineSession } from "../src/engines/types.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { busyPeer, notBusy, ownerHoldNote, stillWorking, waitFree } from "../src/runner/task-abort.ts";
import { ONLY_DONE_REASON } from "../src/runner/worker.ts";
import { insertAgent } from "../src/db/agents.ts";
import { setSetting } from "../src/db/settings.ts";

// Пауза владельца прерывает исполнителя на задаче; снятие паузы и взятие не дают задачу второму,
// пока первый на ней (SPR-44: два агента в одной рабочей копии).

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, extra: { taskFreeWaitMs?: number; review?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-hold-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: extra.review ?? false }), "2026-11-25 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  const fake = createFakeAdapter({ delayMs: 10 });
  // сессии доски по задачам — чтобы «агент» прерванного запуска мог позвать done после паузы;
  // задача *-AGENTHOLD: агент сам ставит паузу (sheber hold) и не выходит, пока его не остановят
  const sessions = new Map<string, EngineSession>();
  const engine: EngineAdapter = {
    ...fake,
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (job.taskId) sessions.set(job.taskId, job.session);
      if (job.taskId?.endsWith("AGENTHOLD")) {
        await job.session.hold("агент ждёт ответа");
        await new Promise<void>((r) => {
          if (job.signal.aborted) return r();
          job.signal.addEventListener("abort", () => r(), { once: true });
        });
        yield { type: "end", exit_code: null, error: "остановлен" };
        return;
      }
      yield* fake.run(job);
    },
  };
  const pool = createPool({
    db, board, bus, mergeQueue, engines: { fake: engine, claude: engine }, pollMs: 20,
    ...(extra.taskFreeWaitMs !== undefined ? { taskFreeWaitMs: extra.taskFreeWaitMs } : {}),
  });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board, pool });
  // хронология «кто на какой задаче» по событиям состояния: двое живых на одной задаче — ошибка
  const on = new Map<string, string | null>();
  const doubles: string[] = [];
  const off = bus.on((ev) => {
    if (ev.type !== "runner.state") return;
    on.set(ev.name, ev.alive ? ev.task_id : null);
    const ids = [...on.values()].filter((x): x is string => !!x);
    if (new Set(ids).size !== ids.length) doubles.push(ids.join(","));
  });
  t.after(async () => {
    off();
    await pool.stopAll();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const url = (id: string, what: string) => `/api/projects/${pid}/tasks/${id}/${what}`;
  return { db, pid, board, pool, app, mk, url, sessions, doubles };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const events = (s: { db: Parameters<typeof getTaskDetail>[0]; pid: number }, id: string) => getTaskDetail(s.db, s.pid, id)!.events;

test("пауза владельца через API прерывает запуск: исполнитель ушёл, задача в hold, done прерванного не проходит", async (t) => {
  const s = await setup(t);
  const id = "SPR-1-A-SLOW";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  assert.equal(s.pool.busyOn(s.pid, id), "dev-1");

  const r = await s.app.inject({ method: "POST", url: s.url(id, "hold"), payload: { reason: "подожди меня" } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(TaskSchema.parse(r.json()).status, "hold");

  // ответ — когда исполнитель уже не на задаче: в runners его на ней нет, запусков нет
  assert.equal(s.pool.busyOn(s.pid, id), null);
  assert.ok(s.pool.list(s.pid).every((x) => x.task_id !== id), JSON.stringify(s.pool.list(s.pid)));
  assert.equal(runningRuns(s.db, s.pid).length, 0);
  const task = getTask(s.db, s.pid, id)!;
  assert.equal(task.status, "hold", "прерванный исполнитель не вернул задачу в new");
  assert.equal(task.hold_reason, "подожди меня");

  // журнал: пауза от owner, отдельная строка о прерванном запуске
  const ev = events(s, id);
  const hold = ev.find((e) => e.kind === "hold_owner")!;
  assert.equal(hold.who, "owner");
  assert.equal(hold.text, "HOLD: подожди меня");
  assert.ok(ev.some((e) => e.text === ownerHoldNote("dev-1")), JSON.stringify(ev.map((e) => e.text)));
  assert.equal(ownerHoldNote("dev-1"), "пауза владельца: запуск dev-1 прерван");

  // «агент» прерванного запуска зовёт done — задача не в work, закрытие отклонено
  const done = await s.sessions.get(id)!.done();
  assert.equal(done.ok, false);
  assert.match(done.message, /не в work/);
  assert.equal(getTask(s.db, s.pid, id)!.status, "hold");
});

test("пауза не по API (board.hold владельца, как из Telegram) тоже прерывает; resume сразу после неё ждёт ухода исполнителя", async (t) => {
  const s = await setup(t);
  const id = "SPR-1-A-SLOW";
  s.mk(id);
  // второй исполнитель ждёт рядом: после resume он мог бы взять задачу, пока первый ещё на ней
  await s.pool.start(s.pid, { count: 2 });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  const first = s.pool.busyOn(s.pid, id)!;
  assert.ok(first);

  s.board.hold(s.pid, id, "стоп", "owner");
  // прерывание асинхронное: сразу после паузы исполнитель ещё на задаче
  assert.equal(s.pool.busyOn(s.pid, id), first);
  const r = await s.app.inject({ method: "POST", url: s.url(id, "resume") });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(s.pool.busyOn(s.pid, id) === first, false, "resume ответил, пока прерванный ещё на задаче");
  assert.ok(events(s, id).some((e) => e.text === ownerHoldNote(first)));
  assert.equal(s.pool.list(s.pid).find((x) => x.name === first)!.alive, false);

  // задачу может взять другой исполнитель — но не одновременно с первым
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(s.doubles, []);
});

test("пауза агента (sheber hold) исполнителя не прерывает; resume, пока он на задаче, — 409 с именем", async (t) => {
  const s = await setup(t, { taskFreeWaitMs: 150 });
  const id = "SPR-1-A-AGENTHOLD";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => getTask(s.db, s.pid, id)!.status === "hold");
  await new Promise((res) => setTimeout(res, 100));
  // пауза агента: kind hold, от исполнителя, запуск не прерван
  const hold = events(s, id).find((e) => e.text === "HOLD: агент ждёт ответа")!;
  assert.equal(hold.kind, "hold");
  assert.equal(hold.who, "dev-1");
  assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
  assert.ok(!events(s, id).some((e) => e.text.startsWith("пауза владельца")));

  const r = await s.app.inject({ method: "POST", url: s.url(id, "resume") });
  assert.equal(r.statusCode, 409, r.body);
  assert.deepEqual(ApiErrorSchema.parse(r.json()), { error: "conflict", message: stillWorking("dev-1") });
  assert.equal(stillWorking("dev-1"), "исполнитель dev-1 ещё работает над задачей — подождите или остановите его");
  assert.equal(getTask(s.db, s.pid, id)!.status, "hold");

  // остановили — снятие паузы проходит
  await s.pool.stop(s.pid, "dev-1");
  const ok = await s.app.inject({ method: "POST", url: s.url(id, "resume") });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(getTask(s.db, s.pid, id)!.status, "new");
});

test("resume задачи не в hold — прежний 409 без ожидания исполнителя", async (t) => {
  const s = await setup(t, { taskFreeWaitMs: 5000 });
  s.mk("SPR-1-A-ONE");
  const t0 = Date.now();
  const r = await s.app.inject({ method: "POST", url: s.url("SPR-1-A-ONE", "resume") });
  assert.equal(r.statusCode, 409);
  assert.match(ApiErrorSchema.parse(r.json()).message, /нет в hold/);
  assert.ok(Date.now() - t0 < 2000);
});

test("взятие проверяет пул: задачу, на которой стоит живой исполнитель, второй не берёт", async (t) => {
  const s = await setup(t);
  const id = "SPR-1-A-AGENTHOLD";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => getTask(s.db, s.pid, id)!.status === "hold");
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
  // другой путь снятия паузы — мимо маршрута, без ожидания пула
  s.board.resume(s.pid, id);
  assert.equal(getTask(s.db, s.pid, id)!.status, "new");
  await s.pool.start(s.pid, { count: 1 });
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(getTask(s.db, s.pid, id)!.status, "new", "второй исполнитель взял задачу, на которой стоит первый");
  assert.deepEqual(s.doubles, []);
});

test("resume задачи в work с живым исполнителем — 409 сразу, без ожидания его ухода", async (t) => {
  const s = await setup(t, { taskFreeWaitMs: 5000 });
  const id = "SPR-1-A-SLOW";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
  const t0 = Date.now();
  const r = await s.app.inject({ method: "POST", url: s.url(id, "resume") });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(ApiErrorSchema.parse(r.json()).message, /нет в hold/);
  assert.ok(Date.now() - t0 < 2000, `resume ждал исполнителя ${Date.now() - t0} мс`);
  assert.equal(getTask(s.db, s.pid, id)!.status, "work");
});

/** dev-1 стоит на задаче, сам поставив паузу; паузу сняли мимо маршрута — задача new, но исполнитель ещё на ней. */
async function busyAfterResume(t: Parameters<typeof setup>[0], limit: boolean, review = false) {
  const s = await setup(t, { review });
  // предел 1 сессия: сессию держит dev-1, и без фильтра в engineWait второй ждал бы движок на чужой задаче
  if (limit) setSetting(s.db, "engine_concurrency", JSON.stringify({ claude: 1, fake: 1 }));
  const id = "SPR-1-A-AGENTHOLD";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => getTask(s.db, s.pid, id)!.status === "hold");
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
  s.board.resume(s.pid, id);
  return { s, id };
}

for (const limit of [false, true]) {
  const what = limit ? "движок на пределе (engineWait)" : "движок свободен (nextTask)";
  test(`исполнитель дня (only) не берёт задачу живого соседа и выходит сразу — ${what}`, async (t) => {
    const { s, id } = await busyAfterResume(t, limit);
    const day = s.pool.startOnly(s.pid, { only: (x) => x.id === id });
    const reason = await Promise.race([day.finished, new Promise<string>((r) => setTimeout(() => r("не вышел"), 3000))]);
    assert.equal(reason, ONLY_DONE_REASON);
    assert.equal(getTask(s.db, s.pid, id)!.status, "new");
    assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
    assert.deepEqual(s.doubles, []);
  });

  test(`агент не берёт задачу живого соседа и не ждёт движок ради неё — ${what}`, async (t) => {
    const { s, id } = await busyAfterResume(t, limit);
    const a = insertAgent(s.db, { name: "be-agent", role: "worker", engine: "claude", allowed_commands: [] });
    await s.pool.startAgent(s.pid, { agent_id: a.id });
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(getTask(s.db, s.pid, id)!.status, "new", "агент взял задачу, на которой стоит dev-1");
    const me = s.pool.list(s.pid).find((x) => x.name === "be-agent")!;
    assert.doesNotMatch(me.reason ?? "", /ждёт движок/, JSON.stringify(me));
    assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
    assert.deepEqual(s.doubles, []);
  });

  // проект с проверкой: и обычный исполнитель, и агент проходят взятие и ожидание движка с проверкой включённой
  test(`проект с проверкой: исполнитель, агент-исполнитель и агент-проверяющий не берут задачу живого соседа — ${what}`, async (t) => {
    const { s, id } = await busyAfterResume(t, limit, true);
    const w = insertAgent(s.db, { name: "be-agent", role: "worker", engine: "claude", allowed_commands: [] });
    await s.pool.startAgent(s.pid, { agent_id: w.id });
    const r = insertAgent(s.db, { name: "rv-agent", role: "reviewer", engine: "claude", allowed_commands: [] });
    await s.pool.startAgent(s.pid, { agent_id: r.id });
    await s.pool.start(s.pid, { count: 1 });
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(getTask(s.db, s.pid, id)!.status, "new", "задачу живого dev-1 взял сосед");
    for (const n of ["be-agent", "rv-agent"]) {
      const me = s.pool.list(s.pid).find((x) => x.name === n);
      assert.doesNotMatch(me?.reason ?? "", /ждёт движок/, JSON.stringify(me));
    }
    assert.equal(s.pool.busyOn(s.pid, id), "dev-1");
    assert.deepEqual(s.doubles, []);
  });
}

test("пауза владельца: исполнитель не ушёл за время ожидания — ответ всё равно 200, задача в hold", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const app = Fastify();
  registerErrorHandler(app);
  let asked = 0;
  registerTasks(app, { db: s.db, board: s.board, pool: { waitTaskFree: async () => (asked++, "dev-9") } });
  t.after(() => app.close());
  const r = await app.inject({ method: "POST", url: s.url("SPR-1-A-ONE", "hold"), payload: { reason: "стоп" } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(TaskSchema.parse(r.json()).status, "hold");
  assert.equal(asked, 1);
});

test("повторное прерывание того же исполнителя не дублирует строку журнала", async (t) => {
  const s = await setup(t);
  const id = "SPR-1-A-AGENTHOLD";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => s.pool.busyOn(s.pid, id) === "dev-1");
  const [a, b] = await Promise.all([s.pool.abortTask(s.pid, id), s.pool.abortTask(s.pid, id)]);
  assert.deepEqual(a, ["dev-1"]);
  assert.deepEqual(b, ["dev-1"]);
  assert.equal(events(s, id).filter((e) => e.text === ownerHoldNote("dev-1")).length, 1);
  assert.equal(s.pool.busyOn(s.pid, id), null);
});

test("автоматическая пауза пишется от исполнителя задачи, не от owner, и его не прерывает", async (t) => {
  const s = await setup(t);
  const id = "SPR-1-A-SLOW";
  s.mk(id);
  await s.pool.start(s.pid, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  s.board.hold(s.pid, id, "сервис", "auto");
  const hold = events(s, id).find((e) => e.text === "HOLD: сервис")!;
  assert.equal(hold.kind, "hold_auto");
  assert.equal(hold.who, "dev-1");
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(!events(s, id).some((e) => e.text.startsWith("пауза владельца")));
});

test("busyPeer, notBusy и waitFree", async () => {
  const peers = [
    { name: "a", alive: true, task: "T-1" },
    { name: "b", alive: false, task: "T-2" },
    { name: "c", alive: true, task: null },
  ];
  assert.equal(busyPeer(peers, "T-1"), "a");
  assert.equal(busyPeer(peers, "T-1", "a"), null, "себя не считаем");
  assert.equal(busyPeer(peers, "T-2"), null, "мёртвый не держит задачу");
  assert.equal(busyPeer([], "T-1"), null);
  const task = (id: string) => ({ id }) as Task;
  assert.equal(notBusy("c", () => peers)(task("T-1")), false);
  assert.equal(notBusy("c", () => peers)(task("T-3")), true);
  assert.equal(notBusy("c", () => peers, () => false)(task("T-3")), false, "only сохраняется");

  let n = 0;
  assert.equal(await waitFree(() => (++n < 3 ? "a" : null), 1000, 5), null);
  assert.equal(await waitFree(() => "a", 30, 5), "a");
});
