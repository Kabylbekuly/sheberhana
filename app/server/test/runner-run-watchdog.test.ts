import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { getRunMaxMin, getRunSilentLimitMin, setSetting } from "../src/db/settings.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createRunWatchdog, watchdogEnv } from "../src/runner/run-watchdog.ts";
import type { WatchdogSignal } from "../src/runner/run-watchdog.ts";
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
  overload?: () => string | null,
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
    ...(overload ? { overload } : {}),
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

// ---------- перегрузка машины: время перегрузки не в счёт, но не больше чем вдвое ----------

test("сторож: тишина при перегрузке — отсрочка с записью один раз, пауза после 25 мин тишины без перегрузки", (t) => {
  const c = fakeClock(t);
  let busy: string | null = null;
  const trips: string[] = [];
  const defers: WatchdogSignal[] = [];
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, (s) => trips.push(s.reason), {
    overloaded: () => busy,
    onDefer: (s) => defers.push(s),
  });
  t.after(() => w.stop());
  c.at += 15 * MIN;
  assert.equal(w.check(), null);
  busy = "нагрузка 31 на 12 ядер, порог 24";
  c.at += 10 * MIN; // 25 мин тишины, из них 10 — перегрузка
  assert.equal(w.check(), null);
  assert.equal(defers.length, 1);
  assert.equal(defers[0]!.kind, "silent");
  assert.match(defers[0]!.reason, /^молчит 25 мин, но машина перегружена \(нагрузка 31 на 12 ядер, порог 24\): время перегрузки не в счёт, предел продлевается не дальше 50 мин$/);
  busy = null;
  c.at += 5 * MIN;
  assert.equal(w.check(), null, "без перегрузки 20 мин — ещё рано");
  assert.equal(defers.length, 1, "отсрочка пишется один раз");
  c.at += 5 * MIN;
  assert.equal(w.check()?.reason, "молчал 25 мин, не считая 10 мин перегрузки машины");
  assert.deepEqual(trips, ["молчал 25 мин, не считая 10 мин перегрузки машины"]);
});

test("сторож: перегрузка всё время — пауза не дальше двойного предела", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {}, { overloaded: () => "давление памяти высокое" });
  t.after(() => w.stop());
  for (let i = 0; i < 49; i++) {
    c.at += MIN;
    assert.equal(w.check(), null, `минута ${i + 1}`);
  }
  c.at += MIN;
  assert.equal(w.check()?.reason, "молчал 50 мин, из них 50 мин машина была перегружена");
});

test("сторож: событие обнуляет и тишину, и счёт перегрузки в ней; новая отсрочка снова пишется", (t) => {
  const c = fakeClock(t);
  let busy: string | null = "давление памяти высокое";
  const defers: string[] = [];
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {}, { overloaded: () => busy, onDefer: (s) => defers.push(s.kind) });
  t.after(() => w.stop());
  c.at += 30 * MIN;
  assert.equal(w.check(), null);
  w.touch();
  busy = null;
  c.at += 24 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check()?.reason, "молчал 25 мин", "перегрузка прошлой тишины не переносится");
  assert.deepEqual(defers, ["silent"]);
});

test("сторож: предел всего запуска при перегрузке тоже продлевается, но не дальше двойного", (t) => {
  const c = fakeClock(t);
  let busy: string | null = null;
  const defers: WatchdogSignal[] = [];
  const w = createRunWatchdog({ maxMin: 120, silentMin: 0 }, () => {}, { overloaded: () => busy, onDefer: (s) => defers.push(s) });
  t.after(() => w.stop());
  c.at += 100 * MIN;
  w.check();
  busy = "нагрузка 40 на 12 ядер, порог 24";
  c.at += 30 * MIN;
  assert.equal(w.check(), null);
  assert.equal(defers[0]?.kind, "max");
  assert.match(defers[0]!.reason, /^идёт дольше 120 мин, но машина перегружена/);
  busy = null;
  c.at += 19 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check()?.reason, "шёл дольше 120 мин, не считая 30 мин перегрузки машины");

  const c2 = createRunWatchdog({ maxMin: 120, silentMin: 0 }, () => {}, { overloaded: () => "давление памяти высокое" });
  t.after(() => c2.stop());
  c.at += 239 * MIN;
  assert.equal(c2.check(), null);
  c.at += 1 * MIN;
  assert.equal(c2.check()?.reason, "шёл дольше 240 мин, из них 240 мин машина была перегружена");
});

test("сторож: без признака перегрузки — как прежде, отсрочек нет", (t) => {
  const c = fakeClock(t);
  const defers: string[] = [];
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {}, { onDefer: (s) => defers.push(s.reason) });
  t.after(() => w.stop());
  c.at += 25 * MIN;
  assert.equal(w.check()?.reason, "молчал 25 мин");
  assert.deepEqual(defers, []);
});

test("запуск: машина перегружена — 25 мин тишины не ставят на паузу, в журнале задачи отсрочка", async (t) => {
  const c = fakeClock(t);
  const s = await runOne(
    t,
    {},
    async function* () {
      yield { type: "step", tool: "Bash", text: "npm test" };
      c.at += 30 * MIN;
      await new Promise((r) => setTimeout(r, 40));
      yield { type: "end", exit_code: 0 };
    },
    () => "давление памяти высокое — система выгружает память в подкачку",
  );
  assert.doesNotMatch(s.task.hold_reason ?? "", /молчал|шёл дольше/);
  const notes = listEvents(s.db, s.pid, "SPR-1-A-ONE").filter((e) => e.text.startsWith("молчит 25 мин"));
  assert.equal(notes.length, 1, "отсрочка записана один раз");
  assert.equal(notes[0]!.who, "sheber");
  assert.match(notes[0]!.text, /машина перегружена \(давление памяти высокое/);
});

test("сторож: ожидание по hook не копит ни max, ни тишину; working начинает отрезок заново", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  c.at += 10 * MIN;
  w.setAgentState("permission");
  c.at += 300 * MIN;
  assert.equal(w.check(), null, "ожидание сверх max и silent");
  w.setAgentState("permission");
  c.at += 300 * MIN;
  assert.equal(w.check(), null, "повтор уведомления идемпотентен");
  w.setAgentState("working");
  c.at += 24 * MIN;
  assert.equal(w.check(), null, "новый отрезок тишины");
  c.at += 1 * MIN;
  assert.equal(w.check()?.kind, "silent", "после working защита действует");
});

test("сторож: время до вопроса в max засчитано, время вопроса нет", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 0 }, () => {});
  t.after(() => w.stop());
  c.at += 100 * MIN;
  w.setAgentState("question");
  c.at += 500 * MIN;
  w.setAgentState("working");
  c.at += 19 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check()?.reason, "шёл дольше 120 мин");
});

test("сторож: снятие hook-ожидания не снимает live wait и паузу проверки", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  w.wait();
  w.setAgentState("question");
  w.setAgentState("question");
  c.at += 400 * MIN;
  w.setAgentState(null);
  c.at += 400 * MIN;
  assert.equal(w.check(), null, "live wait держит");
  w.unwait();
  c.at += 24 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check()?.kind, "silent");

  const w2 = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {});
  t.after(() => w2.stop());
  w2.pause();
  w2.setAgentState("permission");
  w2.setAgentState("working");
  c.at += 100 * MIN;
  assert.equal(w2.check(), null, "пауза проверки держит");
  w2.resume();
  c.at += 25 * MIN;
  assert.equal(w2.check()?.kind, "silent");
});

test("сторож: finished не отключает сторожа, null снимает ожидание", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  w.setAgentState("permission");
  w.setAgentState("finished");
  c.at += 25 * MIN;
  assert.equal(w.check()?.kind, "silent");
  const w2 = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {});
  t.after(() => w2.stop());
  w2.setAgentState("question");
  w2.setAgentState(null);
  c.at += 25 * MIN;
  assert.equal(w2.check()?.kind, "silent");
});

test("сторож: без hooks прежние пределы, перегрузка продлевает как раньше", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {}, { overloaded: () => "тесты" });
  t.after(() => w.stop());
  c.at += 24 * MIN;
  w.check();
  c.at += 1 * MIN;
  assert.equal(w.check(), null, "отсрочка перегрузкой");
  c.at += 25 * MIN;
  assert.equal(w.check()?.kind, "silent", "двойной предел");
});

test("сторож: ресурсная пауза дольше двойного лимита не вызывает ни max, ни silent; после resume — новый отрезок", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  c.at += 10 * MIN;
  w.setMemoryPaused(true);
  c.at += 1000 * MIN;
  assert.equal(w.check(), null, "пауза сверх 2×max");
  w.setMemoryPaused(false);
  c.at += 24 * MIN;
  assert.equal(w.check(), null, "тишина начата заново");
  c.at += 1 * MIN;
  assert.equal(w.check()?.kind, "silent");
});

test("сторож: max не считает паузу, но считает рабочее время до и после неё; границы между тиками", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 0 }, () => {});
  t.after(() => w.stop());
  c.at += 100 * MIN; // без проверки между: рабочее время до паузы
  w.setMemoryPaused(true);
  c.at += 500 * MIN;
  w.setMemoryPaused(false); // без проверки между: время паузы — ожидание
  c.at += 19 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check()?.reason, "шёл дольше 120 мин");
});

test("сторож: повторные переключения ресурсной паузы идемпотентны", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 0 }, () => {});
  t.after(() => w.stop());
  w.setMemoryPaused(false);
  w.setMemoryPaused(true);
  c.at += 200 * MIN;
  w.setMemoryPaused(true);
  c.at += 200 * MIN;
  w.setMemoryPaused(false);
  w.setMemoryPaused(false);
  c.at += 119 * MIN;
  assert.equal(w.check(), null, "400 мин паузы не в счёт, повторы ничего не добавили");
  w.setMemoryPaused(true);
  c.at += 50 * MIN;
  w.setMemoryPaused(false);
  c.at += 1 * MIN;
  assert.equal(w.check()?.kind, "max", "120 мин работы набралось");
});

test("сторож: пересечение ресурсной паузы с hook, live wait и паузой проверки вычитается один раз", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  c.at += 10 * MIN;
  w.setAgentState("question");
  c.at += 100 * MIN;
  w.setMemoryPaused(true); // пересечение с hook
  c.at += 100 * MIN;
  w.setAgentState("working");
  c.at += 100 * MIN;
  assert.equal(w.check(), null, "память держит после снятия hook");
  w.wait();
  c.at += 100 * MIN;
  w.setMemoryPaused(false);
  c.at += 100 * MIN;
  assert.equal(w.check(), null, "live wait держит после снятия памяти");
  w.unwait();
  // работа: 10 мин до вопроса; всё остальное — ожидание. Двойное вычитание дало бы отрицательное и отсрочило max
  c.at += 109 * MIN;
  assert.equal(w.check()?.kind, "silent", "после снятия всех ожиданий тишина отсчитана заново");
});

test("сторож: пересечение с паузой проверки — max не считает ресурсную паузу, тишина после resume заново", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 120, silentMin: 25 }, () => {});
  t.after(() => w.stop());
  w.pause();
  w.setMemoryPaused(true);
  c.at += 300 * MIN;
  w.setMemoryPaused(false);
  assert.equal(w.check(), null, "проверка ещё идёт");
  c.at += 90 * MIN;
  assert.equal(w.check(), null, "пауза проверки держит тишину, max без ресурсной паузы ещё не вышел");
  w.resume();
  c.at += 25 * MIN;
  assert.equal(w.check()?.kind, "silent");
});

test("сторож: без ресурсной паузы прежняя перегрузка; ресурсная пауза при перегрузке не продлевает лимит", (t) => {
  const c = fakeClock(t);
  const w = createRunWatchdog({ maxMin: 0, silentMin: 25 }, () => {}, { overloaded: () => "тесты" });
  t.after(() => w.stop());
  c.at += 30 * MIN;
  assert.equal(w.check(), null, "перегрузка отсрочила предел");
  w.setMemoryPaused(true);
  c.at += 1000 * MIN;
  assert.equal(w.check(), null);
  w.setMemoryPaused(false);
  c.at += 24 * MIN;
  assert.equal(w.check(), null);
  c.at += 1 * MIN;
  assert.equal(w.check(), null, "перегрузка по-прежнему продлевает до двойного");
  c.at += 25 * MIN;
  assert.equal(w.check()?.kind, "silent");
});
