import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { addEvent, getTask, getTaskDetail } from "../src/db/tasks.ts";
import { currentLaunch, setLaunchSettings } from "../src/db/launches.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { nowMinute } from "../src/core/time.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import type { Pool } from "../src/runner/pool.ts";
import {
  LAUNCH_DONE_REASON,
  LAUNCH_OWNER_PREFIX,
  LAUNCH_RESUME_REASON,
  LAUNCH_STOP_REASON,
  allowedIds,
  createLauncher,
} from "../src/runner/launch.ts";
import type { Launcher } from "../src/runner/launch.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

async function makeRepo(root: string, name: string): Promise<string> {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

/** Два временных репозитория-проекта на одной базе; пул и планировщик создаются отдельно (для «перезапуска»). */
async function setup(t: T, opts: { autoMerge?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-launch-")));
  const db = openDb(":memory:");
  const pids: number[] = [];
  for (const name of ["alpha", "beta"]) {
    const repo = await makeRepo(root, name);
    const p = insertProject(
      db,
      CreateProjectSchema.parse({ name, path: repo, check: "! grep -q bad shared.txt", auto_merge: opts.autoMerge ?? false }),
      "2026-11-25 10:00",
    );
    pids.push(p.id);
  }
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  const pools: Pool[] = [];
  const launchers: Launcher[] = [];
  const newPool = () => {
    const fake = createFakeAdapter({ delayMs: 10 });
    const pool = createPool({ db, board, bus, mergeQueue, engines: { fake, claude: fake }, pollMs: 20 });
    pools.push(pool);
    return pool;
  };
  const newLauncher = (pool: Parameters<typeof createLauncher>[0]["pool"]) => {
    const l = createLauncher({ db, board, bus, pool, pollMs: 50 });
    launchers.push(l);
    return l;
  };
  t.after(async () => {
    for (const l of launchers) l.dispose();
    for (const p of pools) await p.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mk = (pid: number, id: string, extra: { depends_on?: string[]; priority?: string } = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `title ${id}`, scope: [`src/${id}/`], ...extra }));
  return { db, bus, board, mergeQueue, pids, newPool, newLauncher, mk };
}

async function until(cond: () => boolean, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Пул-заглушка: исполнители «запускаются», но ничего не делают и не видны живыми. */
function stubPool(): Parameters<typeof createLauncher>[0]["pool"] {
  let n = 0;
  return {
    startOnly: () => ({ name: `day-${++n}`, finished: new Promise<string>(() => {}) }),
    listAll: () => [],
    stop: async () => [],
  };
}

function rejects(fn: () => unknown, code: string, re?: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof BoardError, String(e));
    assert.equal(e.code, code);
    if (re) assert.match(e.message, re);
    return true;
  });
}

test("allowedIds: отмеченные и транзитивно зависимые", () => {
  const mk = (id: string, deps: string[] = []) =>
    ({ id, depends_on: deps }) as unknown as Parameters<typeof allowedIds>[0][number];
  const set = allowedIds([mk("A"), mk("B", ["A"]), mk("C", ["B"]), mk("D"), mk("E", ["D"])], ["A", "X"]);
  assert.deepEqual([...set].sort(), ["A", "B", "C"]);
});

test("предел 1: на два проекта не больше одного исполнителя, неотмеченные не взяты, день кончается сам, progress", async (t) => {
  const s = await setup(t);
  const [p1, p2] = s.pids as [number, number];
  s.mk(p1, "SPR-1-V-ONE");
  s.mk(p1, "SPR-1-V-TWO");
  s.mk(p1, "SPR-1-V-SKIP");
  s.mk(p2, "SPR-1-V-THREE");
  s.mk(p2, "SPR-1-V-OTHER");
  // возврат до начала дня не считается
  addEvent(s.db, p1, "SPR-1-V-ONE", "2000-01-01 00:00", "rev", "ВОЗВРАЩЕНА С ПРОВЕРКИ: старое", "reject");

  const pool = s.newPool();
  const alive = new Map<string, boolean>();
  let maxEvents = 0;
  let maxPool = 0;
  s.bus.on((ev) => {
    if (ev.type !== "runner.state") return;
    alive.set(`${ev.project_id}/${ev.name}`, ev.alive);
    maxEvents = Math.max(maxEvents, [...alive.values()].filter(Boolean).length);
    maxPool = Math.max(maxPool, pool.listAll().length);
  });
  const launcher = s.newLauncher(pool);
  const v0 = launcher.start({
    tasks: [
      { project_id: p1, task_id: "SPR-1-V-ONE" },
      { project_id: p1, task_id: "SPR-1-V-TWO" },
      { project_id: p2, task_id: "SPR-1-V-THREE" },
    ],
    concurrency: 1,
  });
  assert.equal(v0.status, "running");
  assert.equal(v0.concurrency, 1);
  assert.equal(v0.progress.picked, 3);
  assert.equal(v0.runners.length, 1, "сразу запущен один исполнитель");

  await until(() => launcher.view()!.status !== "running");
  const v = launcher.view()!;
  assert.equal(v.status, "finished");
  assert.ok(v.finished);
  assert.ok(v.reason.startsWith(LAUNCH_OWNER_PREFIX), v.reason);
  assert.match(v.reason, /SPR-1-V-ONE не влита/);
  assert.ok(maxEvents >= 1);
  assert.ok(maxEvents <= 1, `живых по событиям ${maxEvents}`);
  assert.ok(maxPool <= 1, `живых в пуле ${maxPool}`);

  for (const [pid, id] of [
    [p1, "SPR-1-V-ONE"],
    [p1, "SPR-1-V-TWO"],
    [p2, "SPR-1-V-THREE"],
  ] as const) {
    assert.equal(getTask(s.db, pid, id)!.status, "done", id);
  }
  assert.equal(getTask(s.db, p1, "SPR-1-V-SKIP")!.status, "new");
  assert.equal(getTask(s.db, p2, "SPR-1-V-OTHER")!.status, "new");

  // возврат в день считается, расход — по запускам задач дня
  addEvent(s.db, p2, "SPR-1-V-THREE", nowMinute(), "owner", "возврат", "owner_return");
  addEvent(s.db, p2, "SPR-1-V-OTHER", nowMinute(), "owner", "возврат", "owner_return");
  const pr = launcher.view()!.progress;
  assert.deepEqual(pr, {
    picked: 3,
    dependent: 0,
    work: 0,
    done: 3,
    returned: 1,
    held: 0,
    waiting: 0,
    cost_usd: 0.75,
    tokens: 3 * 1350,
  });
  const names = launcher.view()!.tasks.map((x) => `${x.project_name}/${x.task_id}/${x.origin}/${x.merged}`);
  assert.deepEqual(names, [
    "alpha/SPR-1-V-ONE/picked/false",
    "alpha/SPR-1-V-TWO/picked/false",
    "beta/SPR-1-V-THREE/picked/false",
  ]);
  assert.equal(launcher.view()!.tasks[0]!.title, "title SPR-1-V-ONE");
  assert.deepEqual(launcher.view()!.runners, []);
});

test("зависимая от отмеченной берётся после слияния и записывается как dependent; до слияния день идёт", async (t) => {
  const s = await setup(t);
  const [p1] = s.pids as [number, number];
  s.mk(p1, "SPR-1-V-BASE");
  s.mk(p1, "SPR-1-V-NEXT", { depends_on: ["SPR-1-V-BASE"] });
  s.mk(p1, "SPR-1-V-FREE");
  const launcher = s.newLauncher(s.newPool());
  launcher.start({ tasks: [{ project_id: p1, task_id: "SPR-1-V-BASE" }], concurrency: 2 });

  await until(() => getTask(s.db, p1, "SPR-1-V-BASE")!.status === "done" && launcher.view()!.runners.length === 0);
  await pause(200);
  launcher.tick();
  let v = launcher.view()!;
  assert.equal(v.status, "running", "ждёт слияния отмеченной — день идёт");
  assert.equal(getTask(s.db, p1, "SPR-1-V-NEXT")!.status, "new");
  assert.equal(v.tasks.length, 1, "зависимая ещё не взята — в дне её нет");
  assert.equal(v.progress.done, 1);

  const r = await s.mergeQueue.mergeOne(p1, "SPR-1-V-BASE");
  assert.equal(r.result, "merged", r.message);
  await until(() => launcher.view()!.status !== "running");
  v = launcher.view()!;
  assert.equal(v.status, "finished");
  assert.equal(getTask(s.db, p1, "SPR-1-V-NEXT")!.status, "done");
  assert.equal(getTask(s.db, p1, "SPR-1-V-FREE")!.status, "new", "неотмеченная не взята");
  const next = v.tasks.find((x) => x.task_id === "SPR-1-V-NEXT")!;
  assert.equal(next.origin, "dependent");
  assert.equal(v.tasks.find((x) => x.task_id === "SPR-1-V-BASE")!.merged, true);
  assert.equal(v.progress.picked, 1);
  assert.equal(v.progress.dependent, 1);
  assert.equal(v.progress.done, 2);
});

test("auto_merge: день заканчивается причиной «отмеченные задачи сделаны»", async (t) => {
  const s = await setup(t, { autoMerge: true });
  const [p1] = s.pids as [number, number];
  s.mk(p1, "SPR-1-V-ONE");
  s.mk(p1, "SPR-1-V-TWO", { depends_on: ["SPR-1-V-ONE"] });
  setLaunchSettings(s.db, { concurrency: 3 });
  const launcher = s.newLauncher(s.newPool());
  const v0 = launcher.start({ tasks: [{ project_id: p1, task_id: "SPR-1-V-ONE" }] });
  assert.equal(v0.concurrency, 3, "из настройки");
  await until(() => launcher.view()!.status !== "running");
  const v = launcher.view()!;
  assert.equal(v.status, "finished");
  assert.equal(v.reason, LAUNCH_DONE_REASON);
  assert.deepEqual(
    v.tasks.map((x) => [x.task_id, x.origin, x.merged]),
    [
      ["SPR-1-V-ONE", "picked", true],
      ["SPR-1-V-TWO", "dependent", true],
    ],
  );
});

test("stop: день stopped, исполнители остановлены, задачи вернулись в new", async (t) => {
  const s = await setup(t);
  const [p1, p2] = s.pids as [number, number];
  s.mk(p1, "SPR-1-A-SLOW");
  s.mk(p2, "SPR-1-B-SLOW");
  const pool = s.newPool();
  const launcher = s.newLauncher(pool);
  launcher.start({
    tasks: [
      { project_id: p1, task_id: "SPR-1-A-SLOW" },
      { project_id: p2, task_id: "SPR-1-B-SLOW" },
    ],
    concurrency: 2,
  });
  await until(
    () => getTask(s.db, p1, "SPR-1-A-SLOW")!.status === "work" && getTask(s.db, p2, "SPR-1-B-SLOW")!.status === "work",
  );
  const during = launcher.view()!;
  assert.equal(during.progress.work, 2);
  assert.equal(during.runners.length, 2);
  const v = (await launcher.stop())!;
  assert.equal(v.status, "stopped");
  assert.equal(v.reason, LAUNCH_STOP_REASON);
  assert.deepEqual(v.runners, []);
  assert.equal(pool.listAll().length, 0);
  assert.equal(getTask(s.db, p1, "SPR-1-A-SLOW")!.status, "new");
  assert.equal(getTask(s.db, p2, "SPR-1-B-SLOW")!.status, "new");
  assert.equal(currentLaunch(s.db), undefined);
  // после остановки новые исполнители не запускаются
  launcher.tick();
  await pause(100);
  assert.equal(pool.listAll().length, 0);
  await assert.rejects(launcher.stop(), (e: unknown) => e instanceof BoardError && e.code === "conflict");
});

test("resume на новом пуле продолжает running день и возвращает брошенные задачи в new", async (t) => {
  const s = await setup(t);
  const [p1] = s.pids as [number, number];
  s.mk(p1, "SPR-1-V-ONE");
  s.mk(p1, "SPR-1-V-TWO");
  // «до перезапуска»: день идёт, задачу держит исполнитель, которого больше нет
  const before = s.newLauncher(stubPool());
  before.start({
    tasks: [
      { project_id: p1, task_id: "SPR-1-V-ONE" },
      { project_id: p1, task_id: "SPR-1-V-TWO" },
    ],
    concurrency: 1,
  });
  s.board.take(p1, "SPR-1-V-ONE", "day-1");
  before.dispose();
  assert.equal(currentLaunch(s.db)?.status, "running", "dispose день не меняет");

  const pool = s.newPool();
  const launcher = s.newLauncher(pool);
  const v0 = launcher.resume()!;
  assert.equal(v0.status, "running");
  const events = getTaskDetail(s.db, p1, "SPR-1-V-ONE")!.events;
  assert.ok(
    events.some((e) => e.kind === "release" && e.text.includes(LAUNCH_RESUME_REASON)),
    "брошенная задача возвращена в new",
  );
  await until(() => launcher.view()!.status !== "running");
  assert.equal(launcher.view()!.status, "finished");
  assert.equal(getTask(s.db, p1, "SPR-1-V-ONE")!.status, "done");
  assert.equal(getTask(s.db, p1, "SPR-1-V-TWO")!.status, "done");
});

test("resume без идущего дня ничего не делает", async (t) => {
  const s = await setup(t);
  const launcher = s.newLauncher(stubPool());
  assert.equal(launcher.resume(), null);
  assert.equal(launcher.view(), null);
});

test("ошибки start: повторный день, задача не new, нет задачи, отключённый проект", async (t) => {
  const s = await setup(t);
  const [p1, p2] = s.pids as [number, number];
  s.mk(p1, "SPR-1-V-ONE");
  s.mk(p1, "SPR-1-V-TAKEN");
  s.mk(p2, "SPR-1-V-OFF");
  s.board.take(p1, "SPR-1-V-TAKEN", "dev-1");
  updateProject(s.db, p2, { archived: true });
  const launcher = s.newLauncher(stubPool());

  rejects(
    () =>
      launcher.start({
        tasks: [
          { project_id: p1, task_id: "SPR-1-V-TAKEN" },
          { project_id: p1, task_id: "SPR-1-V-NONE" },
          { project_id: p2, task_id: "SPR-1-V-OFF" },
        ],
      }),
    "bad_request",
    /SPR-1-V-TAKEN: не в new.*SPR-1-V-NONE: не найдена.*SPR-1-V-OFF: проект beta отключён/,
  );
  assert.equal(launcher.view(), null, "ничего не записано");

  const v = launcher.start({ tasks: [{ project_id: p1, task_id: "SPR-1-V-ONE" }], concurrency: 1 });
  assert.equal(v.status, "running");
  rejects(() => launcher.start({ tasks: [{ project_id: p1, task_id: "SPR-1-V-ONE" }] }), "conflict");
});
