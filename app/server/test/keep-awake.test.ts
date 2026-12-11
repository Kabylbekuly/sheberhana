import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { allowUnsandboxed, probeSandbox, SANDBOX_MARKER, type ProbeResult } from "../src/engines/sandbox.ts";
import { runCheck } from "../src/runner/check.ts";
import { createKeepAwake, createSleepWatch } from "../src/runner/keep-awake.ts";
import type { AwakeChild, ClockSample, KeepAwakeDeps } from "../src/runner/keep-awake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { runWorker } from "../src/runner/worker.ts";
import { nestedTest } from "./nested.ts";

// Проверки запускают настоящую shell-команду. Чужую песочницу не выдаём за свою
// и не включаем разрешение запуска без защиты ради зелёного теста.
function checkUnavailable(probe: ProbeResult, env: NodeJS.ProcessEnv): string | false {
  if (probe === "missing" && !allowUnsandboxed(env)) return "нет sandbox-exec и разрешения запуска без песочницы";
  if (probe === "nested" && !(env[SANDBOX_MARKER] === "1" && allowUnsandboxed(env))) {
    return "sandbox-exec: вложенная песочница недоступна, нет маркера SHEBERHANA_SANDBOXED=1 или явного разрешения";
  }
  return false;
}

const checkSkip = checkUnavailable(await probeSandbox(), process.env);

test("доступность проверки: пропуск только для missing/nested без разрешённого запуска", () => {
  for (const marker of [undefined, "0", "1"]) {
    for (const allow of [undefined, "0", "1"]) {
      const env = { SHEBERHANA_SANDBOXED: marker, SHEBERHANA_ALLOW_UNSANDBOXED: allow };
      assert.equal(checkUnavailable("ok", env), false);
      assert.equal(checkUnavailable("failed", env), false, "сбой пробы не скрывается пропуском");
      assert.equal(Boolean(checkUnavailable("missing", env)), allow !== "1");
      assert.equal(Boolean(checkUnavailable("nested", env)), marker !== "1" || allow !== "1");
    }
  }
});

interface FakeChild extends AwakeChild {
  cmd: string;
  args: string[];
  killed: boolean;
  exit(): void;
  fail(): void;
}

function fakeSpawner() {
  const spawned: FakeChild[] = [];
  const spawn = (cmd: string, args: string[]): FakeChild => {
    const onExit: (() => void)[] = [];
    const onError: ((e: Error) => void)[] = [];
    const c: FakeChild = {
      cmd,
      args,
      killed: false,
      kill() {
        c.killed = true;
        for (const f of onExit) f();
        return true;
      },
      on(event: "exit" | "error", fn: (() => void) | ((e: Error) => void)) {
        if (event === "exit") onExit.push(fn as () => void);
        else onError.push(fn as (e: Error) => void);
        return c;
      },
      exit: () => onExit.forEach((f) => f()),
      fail: () => onError.forEach((f) => f(new Error("spawn caffeinate ENOENT"))),
    };
    spawned.push(c);
    return c;
  };
  return { spawned, spawn };
}

function mac(extra: Partial<KeepAwakeDeps> = {}) {
  const f = fakeSpawner();
  const k = createKeepAwake({ platform: "darwin", env: {}, pid: 4242, spawn: f.spawn, ...extra });
  return { ...f, k, alive: () => f.spawned.filter((c) => !c.killed) };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("macOS: один caffeinate -i -w <pid> на все удержания, гаснет после последнего", () => {
  const s = mac();
  assert.equal(s.k.active(), false);
  const a = s.k.hold();
  const b = s.k.hold();
  assert.equal(s.spawned.length, 1);
  assert.equal(s.spawned[0]!.cmd, "caffeinate");
  assert.deepEqual(s.spawned[0]!.args, ["-i", "-w", "4242"]);
  assert.equal(s.k.active(), true);
  a();
  a(); // повторное снятие не считается
  assert.equal(s.k.holds(), 1);
  assert.equal(s.k.active(), true);
  b();
  assert.equal(s.k.holds(), 0);
  assert.equal(s.k.active(), false);
  assert.equal(s.spawned[0]!.killed, true);
  // снова есть работа — новый процесс
  const c = s.k.hold();
  assert.equal(s.spawned.length, 2);
  assert.equal(s.alive().length, 1);
  c();
  assert.equal(s.alive().length, 0);
});

test("не macOS — ничего не запускается", () => {
  for (const platform of ["linux", "win32"]) {
    const s = mac({ platform });
    const r = s.k.hold();
    assert.equal(s.spawned.length, 0);
    assert.equal(s.k.active(), false);
    r();
  }
});

test("SHEBERHANA_NO_CAFFEINATE=1 отключает", () => {
  const s = mac({ env: { SHEBERHANA_NO_CAFFEINATE: "1" } });
  s.k.hold()();
  assert.equal(s.spawned.length, 0);
  const on = mac({ env: { SHEBERHANA_NO_CAFFEINATE: "0" } });
  const r = on.k.hold();
  assert.equal(on.spawned.length, 1);
  r();
});

test("нет caffeinate или он вышел сам — сервис не падает", () => {
  const s = mac();
  const r = s.k.hold();
  s.spawned[0]!.fail();
  assert.equal(s.k.active(), false);
  r();
  const broken = createKeepAwake({
    platform: "darwin",
    env: {},
    spawn: () => {
      throw new Error("нельзя");
    },
  });
  const r2 = broken.hold();
  assert.equal(broken.active(), false);
  r2();
  const t = mac();
  const r3 = t.k.hold();
  t.spawned[0]!.exit();
  assert.equal(t.k.active(), false);
  r3();
  assert.equal(t.spawned.length, 1);
});

test("during снимает удержание и при ошибке; shutdown гасит всё", async () => {
  const s = mac();
  await assert.rejects(
    s.k.during(async () => {
      assert.equal(s.k.active(), true);
      throw new Error("x");
    }),
  );
  assert.equal(s.k.active(), false);
  s.k.hold();
  s.k.hold();
  s.k.shutdown();
  assert.equal(s.k.active(), false);
  assert.equal(s.k.holds(), 0);
});

nestedTest("проверка держит caffeinate, пока идёт", { skip: checkSkip }, async () => {
  const s = mac();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-awake-check-"));
  try {
    let during = false;
    const p = runCheck(dir, "sleep 0.2", { keepAwake: s.k });
    await until(() => s.k.active());
    during = true;
    const r = await p;
    assert.equal(r.ok, true, r.output);
    assert.equal(during, true);
    assert.equal(s.k.active(), false);
    // пустая проверка — работы нет, ничего не запускаем
    await runCheck(dir, "", { keepAwake: s.k });
    assert.equal(s.spawned.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function project(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-awake-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-25 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mk = (id: string) => board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  return { db, bus, board, pid: p.id, mk };
}

test("пул: пока исполнитель жив — caffeinate жив, после — нет", async (t) => {
  const s = await project(t);
  const a = mac();
  const mergeQueue = createMergeQueue({ db: s.db, board: s.board, keepAwake: a.k });
  const fake = createFakeAdapter({ delayMs: 10 });
  const pool = createPool({ db: s.db, board: s.board, bus: s.bus, mergeQueue, engines: { fake, claude: fake }, pollMs: 20, keepAwake: a.k });
  t.after(() => pool.stopAll());
  s.mk("SPR-1-A-SLOW");
  await pool.start(s.pid, { count: 2 });
  assert.equal(a.k.active(), true);
  assert.equal(a.spawned.length, 1);
  await until(() => runningRuns(s.db, s.pid).length === 1);
  assert.equal(a.alive().length, 1);
  await pool.stop(s.pid);
  assert.equal(a.k.active(), false);
  assert.equal(a.alive().length, 0);

  // исполнитель сам вышел (задач нет) — caffeinate снят
  s.board.hold(s.pid, "SPR-1-A-SLOW", "тест", "auto");
  await pool.start(s.pid, { count: 1 });
  await until(() => pool.list(s.pid).every((r) => !r.alive));
  assert.equal(a.k.active(), false);
  assert.equal(a.spawned.length, 2);
});

test("слияние держит caffeinate, пока идёт", async (t) => {
  const s = await project(t);
  const a = mac();
  const mq = createMergeQueue({ db: s.db, board: s.board, keepAwake: a.k });
  const p = mq.mergeAll(s.pid);
  assert.equal(a.k.active(), false); // задача ставится в очередь асинхронно
  await until(() => a.spawned.length === 1);
  await p;
  assert.equal(a.k.active(), false);
});

test("сон между шагами: разрыв настенных и монотонных часов", () => {
  let wall = 1_000_000;
  let mono = 0;
  const w = createSleepWatch(() => ({ wall, mono }));
  wall += 5 * 60_000;
  mono += 5 * 60_000;
  assert.equal(w.tick(), null); // долгий шаг без сна — не сон
  wall += 11 * 60_000;
  mono += 1000;
  assert.equal(w.tick(), 11);
  wall += 9 * 60_000;
  assert.equal(w.tick(), null); // меньше 10 минут — молчим
  assert.equal(w.tick(), null); // пустой шаг
});

nestedTest("исполнитель пишет в журнал задачи «компьютер спал N мин»", { skip: checkSkip }, async (t) => {
  const s = await project(t);
  let calls = 0;
  // третий замер — после сна на 25 минут: настенные часы ушли, монотонные нет
  const clock = (): ClockSample => {
    calls++;
    return { wall: 1_000_000 + calls * 10 + (calls >= 3 ? 25 * 60_000 : 0), mono: calls * 10 };
  };
  s.mk("SPR-1-A-ONE");
  const base = {
    db: s.db,
    board: s.board,
    bus: s.bus,
    projectId: s.pid,
    name: "w1",
    engine: "fake",
    engines: { fake: createFakeAdapter({ delayMs: 10 }) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
  };
  await runWorker({ ...base, clock });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done", JSON.stringify(listEvents(s.db, s.pid, "SPR-1-A-ONE")));
  const slept = listEvents(s.db, s.pid, "SPR-1-A-ONE").filter((e) => e.text.startsWith("компьютер спал"));
  assert.deepEqual(slept.map((e) => `${e.who} · ${e.text}`), ["sheber · компьютер спал 25 мин"]);

  // без сна записи нет
  s.mk("SPR-1-A-TWO");
  await runWorker(base);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")!.status, "done", JSON.stringify(listEvents(s.db, s.pid, "SPR-1-A-TWO")));
  assert.equal(listEvents(s.db, s.pid, "SPR-1-A-TWO").filter((e) => e.text.startsWith("компьютер спал")).length, 0);
});
