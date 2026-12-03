import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Runner } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { getRunSilentMinutes, RUN_SILENT_MINUTES_KEY, setRunSilentMinutes, setSetting } from "../src/db/settings.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { listAttention } from "../src/overview/attention.ts";
import { silentRunItems } from "../src/overview/silent-runs.ts";
import { setRunStep } from "../src/runner/session.ts";

function setup() {
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-01 10:00" });
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "npm test" }), "2026-12-01 09:00").id;
  const task = (pid: number, id: string, title = `Задача ${id}`, agent = "auto-1") => {
    board.create(pid, CreateTaskSchema.parse({ id, title, scope: [`src/${id}.ts`] }));
    return board.take(pid, id, agent);
  };
  return { db, board, project, task };
}

function runner(project_id: number, name: string, alive = true): Runner {
  return { project_id, name, task_id: null, alive, idle: false };
}

function atOffset(base: Date, deltaMinutes: number, deltaSeconds = 0): string {
  return nowSecond(new Date(base.getTime() + deltaMinutes * 60_000 + deltaSeconds * 1000));
}

test("getRunSilentMinutes / setRunSilentMinutes: умолчание 15, границы 1..1440, битые значения откатываются к 15", () => {
  const db = openDb(":memory:");
  assert.equal(getRunSilentMinutes(db), 15);

  assert.equal(setRunSilentMinutes(db, 30), 30);
  assert.equal(getRunSilentMinutes(db), 30);
  assert.equal(setRunSilentMinutes(db, 1), 1);
  assert.equal(getRunSilentMinutes(db), 1);
  assert.equal(setRunSilentMinutes(db, 1440), 1440);
  assert.equal(getRunSilentMinutes(db), 1440);

  for (const invalid of [0, -1, 1441, 12.5, Number.NaN]) {
    assert.throws(() => setRunSilentMinutes(db, invalid));
  }
  assert.equal(getRunSilentMinutes(db), 1440);

  for (const raw of ["", "   ", "0", "-5", "1441", "15.5", "abc"]) {
    setSetting(db, RUN_SILENT_MINUTES_KEY, raw);
    assert.equal(getRunSilentMinutes(db), 15, `для «${raw}» должно быть 15`);
  }
});

test("старый шаг (16 и 23 мин) → пункт run_silent со всеми полями; 15 мин ровно → есть; 14 мин и 14:59 → нет", () => {
  const { db, project, task } = setup();
  const pid = project("alpha");
  task(pid, "SPR-1-A-OLD", "Починить пайплайн", "auto-1");
  const now = new Date(2026, 11, 1, 12, 30, 0);

  const run = insertRun(db, {
    project_id: pid,
    task_id: "SPR-1-A-OLD",
    agent: "auto-1",
    role: "worker",
    engine: "claude",
    model: "claude-opus-5-5",
    started: atOffset(now, -45),
  });
  const stepAt23 = atOffset(now, -23);
  setRunStep(db, run.id, pid, "SPR-1-A-OLD", { kind: "run", text: "запускает npm test", at: stepAt23 });

  const runners = [runner(pid, "auto-1")];
  const { items } = listAttention(db, { runners, now });
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.kind, "run_silent");
  assert.equal(item.project_id, pid);
  assert.equal(item.project_name, "alpha");
  assert.equal(item.task_id, "SPR-1-A-OLD");
  assert.equal(item.title, "Починить пайплайн");
  assert.equal(item.who, "auto-1");
  assert.equal(item.engine, "claude");
  assert.equal(item.model, "claude-opus-5-5");
  assert.equal(item.run_id, run.id);
  assert.equal(item.time, stepAt23);
  assert.equal(item.last_output, stepAt23);
  assert.equal(item.silent_minutes, 23);
  assert.equal(item.last_step, "запускает npm test");
  assert.equal(item.text, "нет вывода 23 мин · claude / claude-opus-5-5 · последний шаг: запускает npm test");

  // 16 минут — пункт есть
  const stepAt16 = atOffset(now, -16);
  setRunStep(db, run.id, pid, "SPR-1-A-OLD", { kind: "think", text: "обдумывает задачу", at: stepAt16 });
  const at16 = listAttention(db, { runners, now }).items;
  assert.equal(at16.length, 1);
  assert.equal(at16[0]!.silent_minutes, 16);

  // ровно 15 минут — пункт есть
  setRunStep(db, run.id, pid, "SPR-1-A-OLD", { kind: "think", text: "обдумывает задачу", at: atOffset(now, -15) });
  assert.equal(listAttention(db, { runners, now }).items.length, 1);

  // 14 мин 59 сек и 14 мин — пункта нет
  setRunStep(db, run.id, pid, "SPR-1-A-OLD", { kind: "think", text: "обдумывает задачу", at: atOffset(now, -14, -59) });
  assert.equal(listAttention(db, { runners, now }).items.length, 0);
  setRunStep(db, run.id, pid, "SPR-1-A-OLD", { kind: "think", text: "обдумывает задачу", at: atOffset(now, -14) });
  assert.equal(listAttention(db, { runners, now }).items.length, 0);
});

test("свежий шаг при старом started — нет пункта; нет шага и старый started — пункт с пустым last_step", () => {
  const { db, project, task } = setup();
  const pid = project("alpha");
  task(pid, "SPR-1-A-FRESH", "Свежий", "auto-1");
  task(pid, "SPR-1-A-NOSTEP", "Без шага", "auto-2");
  const now = new Date(2026, 11, 1, 12, 30, 0);

  const fresh = insertRun(db, {
    project_id: pid,
    task_id: "SPR-1-A-FRESH",
    agent: "auto-1",
    role: "worker",
    engine: "claude",
    model: "claude-sonnet-4-6",
    started: atOffset(now, -40),
  });
  setRunStep(db, fresh.id, pid, "SPR-1-A-FRESH", { kind: "read", text: "читает README.md", at: atOffset(now, -3) });

  const startedAt = atOffset(now, -20);
  const noStep = insertRun(db, {
    project_id: pid,
    task_id: "SPR-1-A-NOSTEP",
    agent: "auto-2",
    role: "worker",
    engine: "codex",
    started: startedAt,
  });

  const items = silentRunItems(db, { runners: [runner(pid, "auto-1"), runner(pid, "auto-2")], now });
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.task_id, "SPR-1-A-NOSTEP");
  assert.equal(item.run_id, noStep.id);
  assert.equal(item.who, "auto-2");
  assert.equal(item.engine, "codex");
  assert.equal(item.model, null);
  assert.equal(item.time, startedAt);
  assert.equal(item.last_output, startedAt);
  assert.equal(item.silent_minutes, 20);
  assert.equal(item.last_step, "");
  assert.equal(item.text, "нет вывода 20 мин · codex");
});

test("отсев: мёртвый/чужой исполнитель, завершённый запуск, запуск без задачи, архивный проект, фильтр проекта", () => {
  const { db, project, task } = setup();
  const pidA = project("alpha");
  const pidB = project("beta");
  const pidArch = project("archived");
  const now = new Date(2026, 11, 1, 12, 30, 0);
  const old = atOffset(now, -30);

  task(pidA, "SPR-1-A-LIVE", "Живой A", "auto-1");
  task(pidA, "SPR-1-A-DEAD", "Мёртвый", "auto-dead");
  task(pidA, "SPR-1-A-DONE", "Закончен", "auto-done");
  task(pidB, "SPR-1-B-LIVE", "Живой B", "auto-1");
  task(pidArch, "SPR-1-C-ARCH", "Архив", "auto-arch");

  const runA = insertRun(db, { project_id: pidA, task_id: "SPR-1-A-LIVE", agent: "auto-1", role: "worker", engine: "claude", started: old });
  insertRun(db, { project_id: pidA, task_id: "SPR-1-A-DEAD", agent: "auto-dead", role: "worker", engine: "claude", started: old });
  const runDone = insertRun(db, { project_id: pidA, task_id: "SPR-1-A-DONE", agent: "auto-done", role: "worker", engine: "claude", started: old });
  finishRun(db, runDone.id, { finished: atOffset(now, -25), status: "ok", exit_code: 0, seconds: 300 });
  // запуск без задачи (например ведущий)
  insertRun(db, { project_id: pidA, task_id: null, agent: "auto-1", role: "lead", engine: "claude", started: old });
  const runB = insertRun(db, { project_id: pidB, task_id: "SPR-1-B-LIVE", agent: "auto-1", role: "worker", engine: "codex", started: old });
  insertRun(db, { project_id: pidArch, task_id: "SPR-1-C-ARCH", agent: "auto-arch", role: "worker", engine: "claude", started: old });
  updateProject(db, pidArch, { archived: true });

  const runners: Runner[] = [
    runner(pidA, "auto-1", true),
    runner(pidA, "auto-dead", false),
    runner(pidA, "auto-done", true),
    runner(pidB, "auto-1", true),
    runner(pidArch, "auto-arch", true),
  ];

  const all = silentRunItems(db, { runners, now });
  assert.deepEqual(all.map((i) => i.run_id), [runA.id, runB.id]);

  // фильтр по проекту
  const onlyB = silentRunItems(db, { runners, project: pidB, now });
  assert.deepEqual(onlyB.map((i) => i.run_id), [runB.id]);

  // исполнитель с тем же именем жив только в другом проекте — запуск в pidA не показывается
  const onlyLiveInB = silentRunItems(db, { runners: [runner(pidB, "auto-1", true)], now });
  assert.deepEqual(onlyLiveInB.map((i) => i.run_id), [runB.id]);

  // пустой список исполнителей — пусто
  assert.deepEqual(silentRunItems(db, { runners: [], now }), []);
});

test("порог 30 из настройки run_silent_minutes и порядок в listAttention", () => {
  const { db, board, project, task } = setup();
  const pid = project("alpha");
  const now = new Date(2026, 11, 1, 12, 30, 0);

  task(pid, "SPR-1-A-Q", "Вопрос", "auto-q");
  board.hold(pid, "SPR-1-A-Q", "нужен ответ?", "agent");
  task(pid, "SPR-1-A-S1", "Молчит 25", "auto-1");
  task(pid, "SPR-1-A-S2", "Молчит 35", "auto-2");
  task(pid, "SPR-1-A-ST", "Сбой", "auto-st");
  board.hold(pid, "SPR-1-A-ST", "auto-st завершился, не закрыв задачу", "auto");

  insertRun(db, { project_id: pid, task_id: "SPR-1-A-S1", agent: "auto-1", role: "worker", engine: "claude", started: atOffset(now, -25) });
  insertRun(db, { project_id: pid, task_id: "SPR-1-A-S2", agent: "auto-2", role: "worker", engine: "claude", started: atOffset(now, -35) });

  const runners = [runner(pid, "auto-1"), runner(pid, "auto-2")];

  // при пороге 15 видны оба, внутри run_silent более свежий last_output (-25) раньше более старого (-35),
  // question выше run_silent, stalled ниже run_silent
  const at15 = listAttention(db, { runners, now }).items;
  assert.deepEqual(
    at15.map((i) => `${i.kind}:${i.task_id}`),
    ["question:SPR-1-A-Q", "run_silent:SPR-1-A-S1", "run_silent:SPR-1-A-S2", "stalled:SPR-1-A-ST"],
  );

  // поднимаем порог до 30 — остаётся только молчит 35
  setRunSilentMinutes(db, 30);
  const at30 = listAttention(db, { runners, now }).items;
  assert.deepEqual(
    at30.map((i) => `${i.kind}:${i.task_id}`),
    ["question:SPR-1-A-Q", "run_silent:SPR-1-A-S2", "stalled:SPR-1-A-ST"],
  );
});

test("время без секунд (YYYY-MM-DD HH:MM) читается с :00; только модель без движка — в тексте одна модель", () => {
  const { db, project, task } = setup();
  const pid = project("alpha");
  task(pid, "SPR-1-A-MIN", "Без секунд", "auto-1");
  // now с 30 секундами: started «12:10» как «12:10:00» даёт 20 мин; без дописывания :00 разбор упал бы и пункта не было
  const now = new Date(2026, 11, 1, 12, 30, 30);
  const run = insertRun(db, { project_id: pid, task_id: "SPR-1-A-MIN", agent: "auto-1", role: "worker", engine: "claude", started: atOffset(now, -40) });
  db.prepare("UPDATE runs SET started = ?, engine = '', model = 'gpt-9' WHERE id = ?").run("2026-12-01 12:10", run.id);

  const items = silentRunItems(db, { runners: [runner(pid, "auto-1")], now });
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.last_output, "2026-12-01 12:10:00");
  assert.equal(item.time, "2026-12-01 12:10:00");
  assert.equal(item.silent_minutes, 20);
  assert.equal(item.engine, null);
  assert.equal(item.model, "gpt-9");
  assert.equal(item.text, "нет вывода 20 мин · gpt-9");
});

test("битое время в runs.started пропускается без падения, пишется в лог один раз и не мешает соседнему запуску", (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const { db, project, task } = setup();
  const pid = project("alpha");
  const now = new Date(2026, 11, 1, 12, 30, 0);

  task(pid, "SPR-1-A-BAD", "Битое время", "auto-1");
  task(pid, "SPR-1-A-OK", "Нормальный", "auto-2");
  insertRun(db, { project_id: pid, task_id: "SPR-1-A-BAD", agent: "auto-1", role: "worker", engine: "claude", started: atOffset(now, -20) });
  db.prepare("UPDATE runs SET started = 'not-a-date' WHERE task_id = 'SPR-1-A-BAD'").run();
  const okRun = insertRun(db, { project_id: pid, task_id: "SPR-1-A-OK", agent: "auto-2", role: "worker", engine: "claude", started: atOffset(now, -20) });

  const runners = [runner(pid, "auto-1"), runner(pid, "auto-2")];
  const items = silentRunItems(db, { runners, now });
  assert.deepEqual(items.map((i) => i.run_id), [okRun.id]);
  assert.equal(errors.mock.callCount(), 1);
  const msg = String(errors.mock.calls[0]!.arguments[0]);
  assert.match(msg, /SPR-1-A-BAD/);
  assert.match(msg, /«not-a-date» не читается/);

  // повторный опрос того же запуска — без новой строки в логе
  silentRunItems(db, { runners, now });
  assert.equal(errors.mock.callCount(), 1);
});
