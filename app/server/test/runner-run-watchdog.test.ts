import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { getRunMaxMin, getRunSilentLimitMin, setSetting } from "../src/db/settings.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createRunWatchdog, watchdogEnv } from "../src/runner/run-watchdog.ts";
import { runWorker } from "../src/runner/worker.ts";

const MIN = 60_000;

/** Подменяет часы сторожа; шаг проверки короткий, чтобы настоящий таймер успел сработать. */
function fakeClock(t: { after: (fn: () => void) => void }) {
  const real = { ...watchdogEnv };
  const c = { at: 1_000_000 };
  watchdogEnv.now = () => c.at;
  watchdogEnv.tickMs = 5;
  t.after(() => Object.assign(watchdogEnv, real));
  return c;
}

async function* untilAborted(job: EngineJob): AsyncGenerator<EngineEvent> {
  if (!job.signal.aborted) await new Promise((r) => job.signal.addEventListener("abort", r, { once: true }));
  yield { type: "end", exit_code: null, error: "остановлен" };
}

async function runOne(
  t: { after: (fn: () => void) => void },
  settings: Record<string, string>,
  run: (job: EngineJob) => AsyncIterable<EngineEvent>,
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-wd-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export function a() {}\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  for (const [k, v] of Object.entries(settings)) setSetting(db, k, v);
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "false" }), "2026-11-25 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "one", scope: ["src/a.ts"] }));
  const adapter: EngineAdapter = { name: "fake", run };
  const outer = new AbortController();
  const r = await runWorker({
    db, board, bus, projectId: p.id, name: "w1", engine: "fake", engines: { fake: adapter },
    review: false, budget: {}, runStart: "2000-01-01 00:00:00", pollMs: 20, signal: outer.signal,
    peers: () => [], setIdle: () => {}, log: () => {},
  });
  return { db, pid: p.id, r, outer, task: getTask(db, p.id, "SPR-1-A-ONE")! };
}

test("настройки: по умолчанию 120 и 25, 0 допустим, мусор — умолчание", () => {
  const db = openDb(":memory:");
  assert.equal(getRunMaxMin(db), 120);
  assert.equal(getRunSilentLimitMin(db), 25);
  setSetting(db, "run_max_min", "0");
  setSetting(db, "run_silent_min", "7");
  assert.equal(getRunMaxMin(db), 0);
  assert.equal(getRunSilentLimitMin(db), 7);
  setSetting(db, "run_max_min", "-3");
  setSetting(db, "run_silent_min", "abc");
  assert.equal(getRunMaxMin(db), 120);
  assert.equal(getRunSilentLimitMin(db), 25);
});

test("сторож: предел всего запуска срабатывает один раз, события его не сбрасывают", (t) => {
  const c = fakeClock(t);
  const trips: string[] = [];
  const w = createRunWatchdog({ maxMin: 120, silentMin: 0 }, (s) => trips.push(s.reason));
  t.after(() => w.stop());
  c.at += 119 * MIN;
  w.touch();
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  w.touch();
  assert.equal(w.check()?.reason, "шёл дольше 120 мин");
  assert.equal(w.check(), null);
  assert.deepEqual(trips, ["шёл дольше 120 мин"]);
});

test("сторож: тишина — по пределу, событие сбрасывает отсчёт", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  c.at += 24 * MIN;
  assert.equal(w.check(), null);
  w.touch();
  c.at += 24 * MIN;
  assert.equal(w.check(), null, "событие сбросило тишину");
  c.at += 1 * MIN;
  const s = w.check();
  assert.equal(s?.kind, "silent");
  assert.equal(s?.reason, "молчал 25 мин");
});

test("сторож: ожидание слота проверки тишиной не считается, после него отсчёт заново", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  w.pause();
  c.at += 90 * MIN;
  assert.equal(w.check(), null);
  w.resume();
  c.at += 24 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check()?.kind, "silent");
});

test("сторож: 0 выключает оба предела", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 0 }, () => assert.fail("не должен срабатывать"));
  c.at += 10_000 * MIN;
  assert.equal(w.check(), null);
  w.stop();
});

test("запуск: молчание дольше предела — запуск прерван, задача на паузе «молчал 25 мин»", async (t) => {
  const c = fakeClock(t);
  const s = await runOne(t, {}, async function* (job) {
    yield { type: "step", tool: "Bash", text: "npm test" };
    c.at += 25 * MIN;
    yield* untilAborted(job);
  });
  assert.equal(s.task.status, "hold");
  assert.match(s.task.hold_reason ?? "", /молчал 25 мин/);
  assert.equal(s.outer.signal.aborted, false, "прерван только запуск");
});

test("запуск: предел всего запуска — пауза «шёл дольше N мин» по настройке", async (t) => {
  const c = fakeClock(t);
  const s = await runOne(t, { run_max_min: "30" }, async function* (job) {
    yield { type: "step", tool: "Bash", text: "npm test" };
    c.at += 30 * MIN;
    yield* untilAborted(job);
  });
  assert.equal(s.task.status, "hold");
  assert.match(s.task.hold_reason ?? "", /шёл дольше 30 мин/);
});

test("запуск: 0 в обеих настройках — долгий и молчаливый запуск не трогается", async (t) => {
  const c = fakeClock(t);
  const s = await runOne(t, { run_max_min: "0", run_silent_min: "0" }, async function* () {
    yield { type: "step", tool: "Bash", text: "npm test" };
    c.at += 1000 * MIN;
    await new Promise((r) => setTimeout(r, 40));
    yield { type: "end", exit_code: 0 };
  });
  // пауза бывает от выхода без done, но не от сторожа
  assert.doesNotMatch(s.task.hold_reason ?? "", /молчал|шёл дольше/);
});

test("запуск: обычный быстрый запуск сторож не трогает", async (t) => {
  fakeClock(t);
  const s = await runOne(t, {}, async function* () {
    yield { type: "step", tool: "Bash", text: "npm test" };
    yield { type: "end", exit_code: 0 };
  });
  assert.doesNotMatch(s.task.hold_reason ?? "", /молчал|шёл дольше/);
});
