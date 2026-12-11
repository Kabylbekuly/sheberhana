import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, ExamSchema, ExamSeriesSchema, StartExamSeriesSchema } from "@sheberhana/shared";
import type { Exam, StartExam, Task } from "@sheberhana/shared";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerExamSeries, seriesDriverFor } from "../src/api/exam-series.ts";
import { BoardError } from "../src/core/errors.ts";
import { nowSecond } from "../src/core/time.ts";
import { getExamSeries, insertExamSeries, seriesCost } from "../src/db/exam-series.ts";
import { examCost, finishExam, getExam, insertExam, listExamItems, updateExamItem } from "../src/db/exams.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { saveLimitSnapshots } from "../src/db/quota.ts";
import { insertTask } from "../src/db/tasks.ts";
import { configurePlanUsage } from "../src/quota/plan-cache.ts";
import { setPlanThreshold } from "../src/quota/plan-usage.ts";
import type { ExamRunner } from "../src/routing/exam.ts";
import { SERIES_RESTART_REASON, SERIES_STOP_REASON, createExamSeries, seriesAreas } from "../src/routing/exam-series.ts";

const T0 = "2026-11-25 10:00";
const SHA = "abcdef1234567";

function mkTask(pid: number, id: string, area: string, merged?: string): Task {
  return {
    id, project_id: pid, title: `Задача ${id}`, sprint: 9, area, priority: "P2", status: "done",
    owner: "dev-1", reviewer: "rev-1", branch: `task/${id}`, scope: ["a.txt"], depends_on: [],
    check: "true", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
    ...(merged ? { merged } : {}),
  };
}

function setup(t: { after: (fn: () => void) => void }) {
  configurePlanUsage({});
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/sheber-series-demo", check: "true" }), T0).id;
  const tasks = (area: string, n: number, merged: string | null = SHA) => {
    for (let i = 0; i < n; i++) insertTask(db, mkTask(pid, `SPR-9-${area}-T${merged ? "" : "N"}${i}`, area, merged ?? undefined), "## Цель\nx\n");
  };
  return { db, pid, tasks };
}

type FakeOpts = {
  /** Расход каждого экзамена. */
  cost?: number;
  /** Экзамен не кончается сам: ждёт release(id) или stop. */
  hold?: boolean;
  /** Ошибка start для запроса. */
  fail?: (req: StartExam) => Error | undefined;
};

/** Фальшивый ExamRunner: настоящие строки exams/exam_items, без движка и git. */
function fakeExams(db: ReturnType<typeof openDb>, opts: FakeOpts = {}) {
  const calls: StartExam[] = [];
  const stopped: number[] = [];
  const gates = new Map<number, { promise: Promise<void>; open: () => void }>();
  const view = (id: number): Exam | null => {
    const e = getExam(db, id);
    return e ? ExamSchema.parse({ ...e, cost_usd: examCost(db, id), items: listExamItems(db, id), summary: [] }) : null;
  };
  const complete = (id: number) => {
    const item = listExamItems(db, id)[0]!;
    updateExamItem(db, item.id, { status: "done", cost_usd: opts.cost ?? 0 });
    finishExam(db, id, "finished", nowSecond(), "прогнано задач: 1");
    gates.get(id)?.open();
  };
  const runner: Pick<ExamRunner, "start" | "stop" | "idle" | "view"> = {
    async start(projectId, req) {
      const err = opts.fail?.(req);
      if (err) throw err;
      calls.push(req);
      const exam = insertExam(db, {
        project_id: projectId, engine: req.engine, model: req.model, size: req.size, complexity: null,
        area: req.area ?? null, budget_usd: req.budget_usd ?? 10, started: nowSecond(),
        items: [{ task_id: "SPR-9-SERVER-T0", title: "t", complexity: "normal", merged: SHA }],
      });
      let open = () => {};
      const promise = new Promise<void>((r) => (open = r));
      gates.set(exam.id, { promise, open });
      if (!opts.hold) complete(exam.id);
      return view(exam.id)!;
    },
    async stop(id) {
      stopped.push(id);
      finishExam(db, id, "stopped", nowSecond(), "остановлен владельцем");
      gates.get(id)?.open();
      return view(id);
    },
    async idle(id) {
      await gates.get(id)?.promise;
    },
    view,
  };
  return { runner, calls, stopped, release: complete };
}

const req = (o: Record<string, unknown>) => StartExamSeriesSchema.parse({ models: [{ engine: "fake", model: "m1" }], ...o });
const pairs = (calls: StartExam[]) => calls.map((c) => `${c.area}×${c.engine}/${c.model}`);

test("серия идёт по порядку «вид × модель», пропускает виды с малым числом влитых задач и связывает экзамены", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("WEB", 5);
  tasks("SERVER", 6);
  tasks("DOCS", 4); // меньше size
  tasks("TEXT", 4);
  tasks("TEXT", 3, null); // без коммита слияния не считаются
  assert.deepEqual(seriesAreas(db, pid, 5), ["SERVER", "WEB"]);
  assert.deepEqual(seriesAreas(db, pid, 4), ["DOCS", "SERVER", "TEXT", "WEB"]);

  const fake = fakeExams(db, { cost: 0.25 });
  const series = createExamSeries({ db, exams: fake.runner });
  const s = series.start(pid, req({ models: [{ engine: "fake", model: "m1" }, { engine: "other", model: "m2" }], size: 5, budget_usd: 50 }));
  assert.equal(s.status, "running");
  assert.deepEqual(s.areas, ["SERVER", "WEB"]);
  await series.idle(s.id);

  assert.deepEqual(pairs(fake.calls), ["SERVER×fake/m1", "SERVER×other/m2", "WEB×fake/m1", "WEB×other/m2"]);
  assert.ok(fake.calls.every((c) => c.size === 5));
  // бюджет экзамена — остаток серии, но не больше обычного потолка экзамена ($10)
  assert.deepEqual(fake.calls.map((c) => c.budget_usd), [10, 10, 10, 10]);
  const done = ExamSeriesSchema.parse(series.view(s.id));
  assert.equal(done.status, "finished");
  assert.equal(done.reason, "прогнано экзаменов: 4");
  assert.equal(done.exam_ids.length, 4);
  assert.equal(done.cost_usd, 1);
  assert.ok(done.finished);
  for (const id of done.exam_ids) assert.equal(getExam(db, id)!.series_id, s.id);
  assert.deepEqual(series.list(pid).map((x) => x.id), [s.id]);
});

test("заданные виды берутся как есть (без повторов), даже если задач мало", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 6);
  tasks("DOCS", 1);
  const fake = fakeExams(db);
  const series = createExamSeries({ db, exams: fake.runner });
  const s = series.start(pid, req({ areas: ["DOCS", "SERVER", "DOCS"] }));
  await series.idle(s.id);
  assert.deepEqual(pairs(fake.calls), ["DOCS×fake/m1", "SERVER×fake/m1"]);
});

test("нет подходящих видов работы или проекта — серия не создаётся", (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("DOCS", 2);
  const series = createExamSeries({ db, exams: fakeExams(db).runner });
  assert.throws(() => series.start(pid, req({})), (e) => e instanceof BoardError && e.code === "bad_request");
  assert.throws(() => series.start(999, req({})), (e) => e instanceof BoardError && e.code === "not_found");
  assert.deepEqual(series.list(pid), []);
});

test("потолок: бюджет экзамена — остаток серии; расход ≥ потолка останавливает серию с причиной", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 5);
  tasks("WEB", 5);
  tasks("DOCS", 5);
  const fake = fakeExams(db, { cost: 0.6 });
  const series = createExamSeries({ db, exams: fake.runner });
  const s = series.start(pid, req({ budget_usd: 1 }));
  await series.idle(s.id);

  // третий вид (WEB) не запущен: после двух экзаменов расход 1.2 ≥ 1
  assert.deepEqual(pairs(fake.calls), ["DOCS×fake/m1", "SERVER×fake/m1"]);
  assert.equal(fake.calls[0]!.budget_usd, 1);
  assert.ok(Math.abs(fake.calls[1]!.budget_usd! - 0.4) < 1e-9, `остаток: ${fake.calls[1]!.budget_usd}`);
  const done = series.view(s.id)!;
  assert.equal(done.status, "stopped");
  assert.equal(done.reason, "потолок расхода серии: $1.20 из $1.00");
  assert.equal(done.cost_usd, 1.2);
  assert.equal(seriesCost(db, s.id), 1.2);
});

test("лимит движка ≥ порога: экзамен не запускается, серия stopped с процентом и временем сброса", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 5);
  const now = new Date();
  const resets = nowSecond(new Date(now.getTime() + 30 * 3_600_000));
  saveLimitSnapshots(db, "claude", null, [{ window: "seven_day", utilization: 0.95, resets_at: resets }], nowSecond(now));
  const fake = fakeExams(db);
  const series = createExamSeries({ db, exams: fake.runner });
  // у fake данных лимита нет — его экзамен идёт; claude на 95% при пороге 90 — стоп
  const models = [{ engine: "fake", model: "m1" }, { engine: "claude", model: "claude-opus" }];
  const s = series.start(pid, req({ models }));
  await series.idle(s.id);
  assert.deepEqual(pairs(fake.calls), ["SERVER×fake/m1"]);
  const done = series.view(s.id)!;
  assert.equal(done.status, "stopped");
  assert.equal(done.reason, `лимит claude: 95%, сброс ${resets}`);
  assert.equal(done.exam_ids.length, 1);

  // порог выше загрузки — та же серия проходит целиком (серию можно запустить снова)
  setPlanThreshold(db, 96);
  const again = series.start(pid, req({ models }));
  await series.idle(again.id);
  assert.deepEqual(pairs(fake.calls).slice(1), ["SERVER×fake/m1", "SERVER×claude/claude-opus"]);
  assert.equal(series.view(again.id)!.status, "finished");

  // ровно на пороге — тоже стоп
  setPlanThreshold(db, 95);
  const edge = series.start(pid, req({ models: [{ engine: "claude", model: "claude-opus" }] }));
  await series.idle(edge.id);
  assert.equal(fake.calls.length, 3);
  assert.match(series.view(edge.id)!.reason, /^лимит claude: 95%/);
});

test("сбой чтения лимита не считается запасом: серия failed, экзамен не запущен", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 5);
  const fake = fakeExams(db);
  const series = createExamSeries({
    db,
    exams: fake.runner,
    planPct: () => {
      throw new Error("сводка лимитов не читается");
    },
  });
  const s = series.start(pid, req({}));
  await series.idle(s.id);
  assert.equal(fake.calls.length, 0);
  const done = series.view(s.id)!;
  assert.equal(done.status, "failed");
  assert.equal(done.reason, "сводка лимитов не читается");
});

test("экзамен без задач пропускается с причиной; занятый экзаменатор — сбой серии", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 5);
  tasks("WEB", 5);
  const skip = fakeExams(db, { fail: (r) => (r.area === "SERVER" ? new BoardError("bad_request", "нет задач вида SERVER") : undefined) });
  const series = createExamSeries({ db, exams: skip.runner });
  const s = series.start(pid, req({}));
  await series.idle(s.id);
  assert.deepEqual(pairs(skip.calls), ["WEB×fake/m1"]);
  const done = series.view(s.id)!;
  assert.equal(done.status, "finished");
  assert.equal(done.reason, "прогнано экзаменов: 1; пропущено: 1 (SERVER × m1: нет задач вида SERVER)");

  const busy = fakeExams(db, { fail: () => new BoardError("conflict", "Экзамен уже идёт") });
  const series2 = createExamSeries({ db, exams: busy.runner });
  const f = series2.start(pid, req({}));
  await series2.idle(f.id);
  assert.equal(series2.view(f.id)!.status, "failed");
  assert.equal(series2.view(f.id)!.reason, "Экзамен уже идёт");
});

test("API: старт 201, второй старт при идущей серии — 409, stop останавливает текущий экзамен и серию", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 5);
  tasks("WEB", 5);
  const fake = fakeExams(db, { hold: true });
  const series = createExamSeries({ db, exams: fake.runner });
  const app = Fastify();
  registerErrorHandler(app);
  registerExamSeries(app, { db, series });
  t.after(() => app.close());
  const base = `/api/projects/${pid}/exam-series`;
  const payload = { models: [{ engine: "fake", model: "m1" }] };

  const bad = await app.inject({ method: "POST", url: base, payload: { models: [] } });
  assert.equal(bad.statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: "/api/projects/999/exam-series", payload })).statusCode, 404);

  const res = await app.inject({ method: "POST", url: base, payload });
  assert.equal(res.statusCode, 201);
  const s = ExamSeriesSchema.parse(res.json());
  assert.equal(s.status, "running");
  assert.equal(s.size, 5);
  assert.equal(s.budget_usd, 10);

  const second = await app.inject({ method: "POST", url: base, payload });
  assert.equal(second.statusCode, 409);

  // первый экзамен идёт и связан с серией
  await new Promise((r) => setImmediate(r));
  const one = ExamSeriesSchema.parse((await app.inject({ method: "GET", url: `/api/exam-series/${s.id}` })).json());
  assert.equal(one.exam_ids.length, 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/exam-series/999" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/api/exam-series/abc" })).statusCode, 404);

  const stop = await app.inject({ method: "POST", url: `/api/exam-series/${s.id}/stop` });
  assert.equal(stop.statusCode, 200);
  const stopped = ExamSeriesSchema.parse(stop.json());
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.reason, SERIES_STOP_REASON);
  assert.deepEqual(fake.stopped, one.exam_ids);
  assert.equal(getExam(db, one.exam_ids[0]!)!.status, "stopped");
  // второй вид после остановки не запускался
  assert.deepEqual(pairs(fake.calls), ["SERVER×fake/m1"]);

  // остановленную серию второй раз не остановить, а новую — можно запустить
  assert.equal((await app.inject({ method: "POST", url: `/api/exam-series/${s.id}/stop` })).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: "/api/exam-series/999/stop" })).statusCode, 404);
  const next = await app.inject({ method: "POST", url: base, payload: { ...payload, areas: ["WEB"] } });
  assert.equal(next.statusCode, 201);
  const n = ExamSeriesSchema.parse(next.json());
  await new Promise((r) => setImmediate(r));
  fake.release(series.view(n.id)!.exam_ids[0]!);
  await series.idle(n.id);
  assert.equal(series.view(n.id)!.status, "finished");

  const list = (await app.inject({ method: "GET", url: base })).json() as { id: number }[];
  assert.deepEqual(list.map((x) => x.id), [n.id, s.id]);
});

test("экзамен, остановленный отдельно, не останавливает серию: она идёт к следующей паре", async (t) => {
  const { db, pid, tasks } = setup(t);
  tasks("SERVER", 5);
  tasks("WEB", 5);
  const fake = fakeExams(db, { hold: true });
  const series = createExamSeries({ db, exams: fake.runner });
  const s = series.start(pid, req({}));
  await new Promise((r) => setImmediate(r));
  await fake.runner.stop(series.view(s.id)!.exam_ids[0]!);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pairs(fake.calls), ["SERVER×fake/m1", "WEB×fake/m1"]);
  fake.release(series.view(s.id)!.exam_ids[1]!);
  await series.idle(s.id);
  assert.equal(series.view(s.id)!.status, "finished");
});

test("рестарт: серия running без ведущего — stopped «сервис перезапущен»; драйвер один на ExamRunner", (t) => {
  const { db, pid } = setup(t);
  const row = insertExamSeries(db, { project_id: pid, models: [{ engine: "fake", model: "m1" }], areas: ["SERVER"], size: 5, budget_usd: 3, started: nowSecond() });
  assert.equal(row.status, "running");
  const fake = fakeExams(db);
  const exams = fake.runner as ExamRunner;
  const driver = seriesDriverFor(db, exams);
  const after = getExamSeries(db, row.id)!;
  assert.equal(after.status, "stopped");
  assert.equal(after.reason, SERIES_RESTART_REASON);
  assert.ok(after.finished);
  assert.equal(seriesDriverFor(db, exams), driver);
  // после рестарта новая серия запускается: старая не держит место
  assert.equal(fake.calls.length, 0);
  assert.throws(() => driver.start(pid, req({})), (e) => e instanceof BoardError && e.code === "bad_request");
});
