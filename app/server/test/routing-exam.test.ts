import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, StartExamSchema } from "@sheberhana/shared";
import type { Complexity, ExamOutcome, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, getProject } from "../src/db/projects.ts";
import { addEvent, getTask, insertTask, listEvents } from "../src/db/tasks.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import { worktreeBase } from "../src/git/worktree.ts";
import { compareDiffs, createExamRunner, examSession, examTaskBody, pickExamTasks } from "../src/routing/exam.ts";
import { complexityUsage } from "../src/routing/report.ts";

const T0 = "2026-11-25 10:00";

const BODY = [
  "## Цель",
  "Поменять shared.txt.",
  "",
  "## Критерии готовности",
  "- [x] shared.txt поменян",
  "- [X] тест есть",
  "",
  "## Итог",
  "Сделано: shared.txt = ID. РЕШЕНИЕ-ПОДСКАЗКА",
  "",
].join("\n");

function mkTask(pid: number, id: string, merged: string, updated: string, complexity?: Complexity): Task {
  return {
    id, project_id: pid, title: `Задача ${id}`, sprint: 9, area: "SERVER", priority: "P2", status: "done",
    owner: "dev-1", reviewer: "rev-1", branch: `task/${id}`, scope: ["shared.txt"], depends_on: [],
    check: "grep -q SPR shared.txt", cost: 1.5, tokens: 1000, returns: 1, created: T0, updated, merged,
    ...(complexity ? { complexity } : {}),
  };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-modelexam-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  const g = (...args: string[]) => gitOk(repo, args);
  await g("init", "-q", "-b", "main");
  await g("config", "user.email", "t@t");
  await g("config", "user.name", "t");
  await g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await g("add", "-A");
  await g("commit", "-qm", "init");
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), T0).id;
  t.after(() => {
    db.close();
    fs.rmSync(worktreeBase(repo), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Влитая задача: ветка task/<id> правит shared.txt и (по желанию) свой файл, слияние --no-ff в main. */
  const merge = async (id: string, o: { updated?: string; complexity?: Complexity; extra?: boolean; area?: string } = {}) => {
    await g("checkout", "-q", "-b", `task/${id}`);
    fs.writeFileSync(path.join(repo, "shared.txt"), `${id}\n`);
    if (o.extra) fs.writeFileSync(path.join(repo, `${id}.txt`), "a\nb\n");
    await g("add", "-A");
    await g("commit", "-qm", id);
    await g("checkout", "-q", "main");
    await g("merge", "-q", "--no-ff", "-m", `Merge ${id}`, `task/${id}`);
    await g("branch", "-D", `task/${id}`);
    const sha = (await g("rev-parse", "HEAD")).stdout.trim();
    const parent = (await g("rev-parse", "HEAD^1")).stdout.trim();
    insertTask(db, { ...mkTask(pid, id, sha, o.updated ?? T0, o.complexity), ...(o.area ? { area: o.area } : {}) }, BODY);
    addEvent(db, pid, id, T0, "dev-1", "взял в работу");
    return { sha, parent };
  };
  return { root, repo, db, pid, g, merge };
}

/** Движок, который перед поддельной работой запоминает задание, файл задачи и коммит копии. */
function spy(inner: EngineAdapter) {
  const seen: { job: EngineJob; file: string; head: string }[] = [];
  const adapter: EngineAdapter = {
    name: "spy",
    async *run(job) {
      const file = fs.readFileSync(job.taskFile!, "utf8");
      const head = (await gitOk(job.cwd, ["rev-parse", "HEAD"])).stdout.trim();
      seen.push({ job, file, head });
      yield* inner.run(job);
    },
  };
  return { adapter, seen };
}

function runner(c: Ctx, engines: Record<string, EngineAdapter>, liveRunners = () => 0) {
  return createExamRunner({ db: c.db, engines, liveRunners, pollMs: 10 });
}

test("examTaskBody: без итога, журнала и отметок", () => {
  const out = examTaskBody(`${BODY}\n## Журнал\n- 2026-11-25 10:00 · dev-1 · сделал\n`);
  assert.match(out, /## Цель\nПоменять shared\.txt\./);
  assert.match(out, /- \[ \] shared\.txt поменян\n- \[ \] тест есть/);
  assert.match(out, /## Итог\n<!--/);
  assert.doesNotMatch(out, /РЕШЕНИЕ|\[x\]|\[X\]|Журнал|сделал/);
  assert.equal(examTaskBody(""), "\n");
});

test("compareDiffs: доля файлов по объединению, отношение строк, пустые диффы", () => {
  const exp = new Map([["a", 4], ["b", 6]]);
  assert.deepEqual(compareDiffs(exp, new Map([["a", 5]])), {
    files_expected: 2, files_actual: 1, files_matched: 1, file_match: 0.5, size_ratio: 0.5,
  });
  assert.deepEqual(compareDiffs(exp, new Map([["a", 1], ["c", 1]])).file_match, 0.333);
  assert.deepEqual(compareDiffs(new Map(), new Map()), {
    files_expected: 0, files_actual: 0, files_matched: 0, file_match: null, size_ratio: null,
  });
});

test("pickExamTasks: свежие первыми, поровну по сложности, без настоящего слияния — мимо", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-E1", { complexity: "easy", updated: "2026-11-20 10:00" });
  await c.merge("SPR-1-SERVER-E2", { complexity: "easy", updated: "2026-11-21 10:00" });
  await c.merge("SPR-1-SERVER-E3", { complexity: "easy", updated: "2026-11-22 10:00" });
  await c.merge("SPR-1-SERVER-H1", { complexity: "hard", updated: "2026-11-20 10:00" });
  await c.merge("SPR-1-SERVER-H2", { complexity: "hard", updated: "2026-11-23 10:00" });
  // «уже была в main»: merged — обычный коммит с одним родителем
  const head = (await c.g("rev-parse", "HEAD^2")).stdout.trim();
  insertTask(c.db, mkTask(c.pid, "SPR-1-SERVER-FF", head, "2026-11-29 10:00", "hard"), BODY);
  insertTask(c.db, { ...mkTask(c.pid, "SPR-1-SERVER-NOMERGE", "", "2026-11-29 10:00"), merged: "-" }, BODY);
  const project = getProject(c.db, c.pid)!;

  const four = await pickExamTasks(c.db, project, 4);
  assert.deepEqual(four.map((i) => i.task_id), ["SPR-1-SERVER-E3", "SPR-1-SERVER-H2", "SPR-1-SERVER-E2", "SPR-1-SERVER-H1"]);
  const all = await pickExamTasks(c.db, project, 30);
  assert.equal(all.length, 5);
  const hard = await pickExamTasks(c.db, project, 5, "hard");
  assert.deepEqual(hard.map((i) => i.task_id), ["SPR-1-SERVER-H2", "SPR-1-SERVER-H1"]);
  assert.deepEqual(await pickExamTasks(c.db, project, 5, "normal"), []);
});

test("pickExamTasks: area оставляет только задачи своего вида, чужого вида нет — пусто, без area — все", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-S1", { updated: "2026-11-20 10:00" });
  await c.merge("SPR-1-WEB-W1", { updated: "2026-11-21 10:00", area: "WEB" });
  await c.merge("SPR-1-WEB-W2", { updated: "2026-11-22 10:00", area: "WEB" });
  const project = getProject(c.db, c.pid)!;
  const web = await pickExamTasks(c.db, project, 10, undefined, "WEB");
  assert.deepEqual(web.map((i) => i.task_id), ["SPR-1-WEB-W2", "SPR-1-WEB-W1"]);
  assert.deepEqual(web.map((i) => i.area), ["WEB", "WEB"]);
  assert.deepEqual((await pickExamTasks(c.db, project, 10, undefined, "SERVER")).map((i) => i.task_id), ["SPR-1-SERVER-S1"]);
  assert.deepEqual(await pickExamTasks(c.db, project, 10, undefined, "CORE"), []);
  assert.equal((await pickExamTasks(c.db, project, 10)).length, 3);
});

test("экзамен на поддельном движке: копия от родителя слияния, задание без итога, доска не меняется, check и сравнение, копия удалена", async (t) => {
  const c = await setup(t);
  const { parent } = await c.merge("SPR-1-SERVER-ONE", { extra: true });
  const before = getTask(c.db, c.pid, "SPR-1-SERVER-ONE")!;
  const eventsBefore = listEvents(c.db, c.pid, "SPR-1-SERVER-ONE").length;
  const branchesBefore = (await c.g("branch", "--list")).stdout;
  const mainBefore = (await c.g("rev-parse", "main")).stdout.trim();
  const { adapter, seen } = spy(createFakeAdapter({ delayMs: 0 }));
  const r = runner(c, { spy: adapter });

  const started = await r.start(c.pid, StartExamSchema.parse({ engine: "spy", model: "new-model", size: 5 }));
  assert.equal(started.status, "running");
  assert.equal(started.items.length, 1);
  assert.equal(started.budget_usd, 10);
  await r.idle(started.id);
  const exam = r.view(started.id)!;

  assert.equal(seen.length, 1);
  const { job, file, head } = seen[0]!;
  assert.equal(head, parent, "копия — от первого родителя коммита слияния");
  assert.equal(path.basename(job.cwd), `exam-${exam.id}-SPR-1-SERVER-ONE`);
  assert.equal(job.model, "new-model");
  assert.deepEqual(job.taskId, "SPR-1-SERVER-ONE");
  assert.match(file, /## Цель/);
  assert.match(file, /- \[ \] shared\.txt поменян/);
  assert.doesNotMatch(file, /РЕШЕНИЕ|взял в работу|merged:|reviewer:|returns:|cost:/);
  assert.match(job.prompt, /SPR-1-SERVER-ONE/);

  // доска: задача та же, журнал не тронут, запусков нет
  assert.deepEqual(getTask(c.db, c.pid, "SPR-1-SERVER-ONE"), before);
  assert.equal(listEvents(c.db, c.pid, "SPR-1-SERVER-ONE").length, eventsBefore);
  assert.equal((c.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n, 0);

  assert.equal(exam.status, "finished");
  const item = exam.items[0]!;
  assert.equal(item.status, "done");
  assert.equal(item.outcome, "done");
  assert.equal(item.check_ok, true);
  // влито: shared.txt (2 строки) и свой файл (2 строки); подделка поменяла только shared.txt
  assert.equal(item.files_expected, 2);
  assert.equal(item.files_actual, 1);
  assert.equal(item.files_matched, 1);
  assert.equal(item.file_match, 0.5);
  assert.equal(item.size_ratio, 0.5);
  assert.equal(item.passed, true);
  assert.equal(item.cost_usd, 0.25);
  assert.equal(item.tokens, 1350);
  assert.match(item.finished!, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.ok(item.finished! >= item.started!, "окончание не раньше начала");
  assert.deepEqual(exam.summary, [
    { engine: "spy", model: "new-model", complexity: "normal", passed: 1, total: 1, avg_cost_usd: 0.25, avg_seconds: item.seconds },
  ]);

  // копия, ветка и файл задачи экзамена убраны; main не тронут
  assert.equal(fs.existsSync(job.cwd), false);
  assert.equal(fs.existsSync(job.taskFile!), false);
  assert.equal((await c.g("branch", "--list")).stdout, branchesBefore);
  assert.equal((await c.g("rev-parse", "main")).stdout.trim(), mainBefore);
  assert.doesNotMatch((await c.g("worktree", "list")).stdout, /\/exam-\d/);

  // сводка — в отчёте выбора модели рядом с реальными запусками
  assert.deepEqual(complexityUsage(c.db, c.pid).exams, exam.summary);
});

test("экзамен: hold модели только записан, упавший check — не прошла", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-HOLDER");
  const holder: EngineAdapter = {
    name: "holder",
    async *run(job) {
      await job.session.hold("непонятно");
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
  const r = runner(c, { holder });
  const e = await r.start(c.pid, { engine: "holder", model: "m", size: 5 });
  await r.idle(e.id);
  const item = r.view(e.id)!.items[0]!;
  assert.equal(item.outcome, "hold");
  assert.equal(item.outcome_text, "непонятно");
  assert.equal(item.check_ok, false, "shared.txt без правки — grep SPR не находит");
  assert.equal(item.files_actual, 0);
  assert.equal(item.passed, false);
  const task = getTask(c.db, c.pid, "SPR-1-SERVER-HOLDER")!;
  assert.equal(task.status, "done");
  assert.equal(task.hold_reason, undefined);
});

test("examSession: проверка, scope и новые задачи отказывают; hold после done не перезаписывает итог", async () => {
  const rec: { outcome: ExamOutcome; text: string } = { outcome: "none", text: "" };
  const s = examSession(rec);
  assert.equal((await s.approve("ok")).ok, false);
  assert.equal((await s.reject("плохо")).ok, false);
  assert.equal((await s.expandScope!("other.txt", "надо")).ok, false);
  assert.equal((await s.discover!({ title: "баг", scope: ["x"], body: "b" } as never)).ok, false);
  assert.equal(rec.outcome, "none", "отказы не меняют итог");
  assert.equal((await s.note("заметка")).ok, true);
  assert.equal((await s.done()).ok, true);
  assert.equal(rec.outcome, "done");
  assert.equal((await s.hold("передумал")).ok, true);
  assert.equal(rec.outcome, "done", "hold после done итог не меняет");
  assert.equal(rec.text, "");
});

test("экзамен: done модели, но check упал — не прошла", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-BADCHECK");
  const wrong: EngineAdapter = {
    name: "wrong",
    async *run(job) {
      fs.writeFileSync(path.join(job.cwd, "shared.txt"), "нет нужной метки\n");
      await job.session.done();
      yield { type: "end", exit_code: 0 };
    },
  };
  const r = runner(c, { wrong });
  const e = await r.start(c.pid, { engine: "wrong", model: "m", size: 5 });
  await r.idle(e.id);
  const item = r.view(e.id)!.items[0]!;
  assert.equal(item.status, "done");
  assert.equal(item.outcome, "done");
  assert.equal(item.files_actual, 1);
  assert.equal(item.check_ok, false);
  assert.equal(item.passed, false);
  assert.equal(item.error, "");
});

test("экзамен: упавший setup — ошибка без прогона модели; exit_code null сохраняет текст ошибки", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-NULLEXIT");
  let runs = 0;
  const nul: EngineAdapter = {
    name: "nul",
    async *run(job) {
      runs++;
      fs.writeFileSync(path.join(job.cwd, "shared.txt"), "SPR-1-SERVER-NULLEXIT\n");
      await job.session.done();
      yield { type: "end", exit_code: null, error: "убит сигналом" };
    },
  };
  const r = runner(c, { nul });
  const e1 = await r.start(c.pid, { engine: "nul", model: "m", size: 5 });
  await r.idle(e1.id);
  const ok = r.view(e1.id)!.items[0]!;
  assert.equal(ok.error, "убит сигналом");

  c.db.prepare("UPDATE projects SET setup = ? WHERE id = ?").run("exit 7", c.pid);
  const e2 = await r.start(c.pid, { engine: "nul", model: "m", size: 5 });
  await r.idle(e2.id);
  const bad = r.view(e2.id)!.items[0]!;
  assert.equal(bad.status, "error");
  assert.equal(bad.error, "setup: код 7");
  assert.equal(bad.passed, false);
  assert.equal(runs, 1, "после упавшего setup движок не запускается");
  assert.doesNotMatch((await c.g("worktree", "list")).stdout, /\/exam-\d/);
});

test("экзамен: движок бросил исключение или вышел с ненулевым кодом — ошибка записана, копия убрана", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-THROW", { updated: "2026-11-26 10:00" });
  await c.merge("SPR-1-SERVER-EXIT", { updated: "2026-11-25 10:00" });
  const bad: EngineAdapter = {
    name: "bad",
    async *run(job) {
      if (job.taskId === "SPR-1-SERVER-THROW") throw new Error("движок упал: boom");
      await job.session.done();
      yield { type: "end", exit_code: 3 };
    },
  };
  const r = runner(c, { bad });
  const e = await r.start(c.pid, { engine: "bad", model: "m", size: 5 });
  await r.idle(e.id);
  const exam = r.view(e.id)!;
  assert.equal(exam.status, "finished");
  const [thrown, exited] = exam.items;
  assert.equal(thrown!.task_id, "SPR-1-SERVER-THROW");
  assert.match(thrown!.error, /движок упал: boom/);
  assert.equal(thrown!.passed, false);
  assert.equal(exited!.task_id, "SPR-1-SERVER-EXIT");
  assert.equal(exited!.error, "код 3");
  assert.equal(exited!.passed, false, "done без правок — дифф пуст");
  assert.doesNotMatch((await c.g("worktree", "list")).stdout, /\/exam-\d/);
});

test("экзамен: два параллельных start — второй отказ, движок с именем свойства объекта — отказ", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-RACE");
  const r = runner(c, { fake: createFakeAdapter({ delayMs: 0 }) }, () => 2);
  const res = await Promise.allSettled([
    r.start(c.pid, { engine: "fake", model: "m", size: 5 }),
    r.start(c.pid, { engine: "fake", model: "m", size: 5 }),
  ]);
  assert.deepEqual(res.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  const rejected = res.find((x) => x.status === "rejected") as PromiseRejectedResult;
  assert.match(String(rejected.reason), /уже идёт/);
  assert.equal((c.db.prepare("SELECT COUNT(*) AS n FROM exams").get() as { n: number }).n, 1);
  await r.stopAll();
  await assert.rejects(r.start(c.pid, { engine: "constructor", model: "m", size: 5 }), /Нет движка constructor/);
});

test("потолок расхода экзамена останавливает экзамен, остальные задачи пропущены", async (t) => {
  const c = await setup(t);
  for (let i = 1; i <= 5; i++) await c.merge(`SPR-1-SERVER-B${i}`, { updated: `2026-11-2${i} 10:00` });
  const r = runner(c, { fake: createFakeAdapter({ delayMs: 0 }) });
  const e = await r.start(c.pid, { engine: "fake", model: "m", size: 5, budget_usd: 0.3 });
  assert.equal(e.items.length, 5);
  await r.idle(e.id);
  const exam = r.view(e.id)!;
  assert.equal(exam.status, "stopped");
  assert.match(exam.reason, /потолок расхода экзамена: \$0\.50 из \$0\.30/);
  assert.deepEqual(exam.items.map((i) => i.status), ["done", "done", "skipped", "skipped", "skipped"]);
  assert.equal(exam.cost_usd, 0.5);
  assert.equal(exam.summary[0]!.total, 2);
  assert.doesNotMatch((await c.g("worktree", "list")).stdout, /\/exam-\d/);
});

test("экзамен ждёт места на машине и не начинается второй параллельно", async (t) => {
  const c = await setup(t);
  await c.merge("SPR-1-SERVER-WAIT");
  let live = 2;
  const { adapter, seen } = spy(createFakeAdapter({ delayMs: 0 }));
  const r = runner(c, { spy: adapter }, () => live);
  const e = await r.start(c.pid, { engine: "spy", model: "m", size: 5 });
  await assert.rejects(r.start(c.pid, { engine: "spy", model: "m", size: 5 }), /уже идёт/);
  await new Promise((res) => setTimeout(res, 80));
  assert.equal(seen.length, 0, "два живых исполнителя — экзамен ждёт");
  assert.equal(r.view(e.id)!.items[0]!.status, "pending");
  live = 1;
  await r.idle(e.id);
  assert.equal(seen.length, 1);
  assert.equal(r.view(e.id)!.status, "finished");
});

test("экзамен: остановка, нет задач, неизвестный движок, перезапуск сервиса", async (t) => {
  const c = await setup(t);
  const r = runner(c, { fake: createFakeAdapter({ delayMs: 0 }) }, () => 2);
  await assert.rejects(r.start(c.pid, { engine: "fake", model: "m", size: 5 }), /Нет влитых задач/);
  await assert.rejects(r.start(c.pid, { engine: "nope", model: "m", size: 5 }), /Нет движка nope/);
  await c.merge("SPR-1-SERVER-STOP");
  await assert.rejects(r.start(c.pid, { engine: "fake", model: "m", size: 5, area: "WEB" }), /Нет влитых задач вида WEB/);
  const e = await r.start(c.pid, { engine: "fake", model: "m", size: 5 });
  const stopped = (await r.stop(e.id))!;
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.items[0]!.status, "skipped");
  await assert.rejects(r.stop(e.id), /не идёт/);

  // экзамен running в базе без живого прогонщика (сервис упал) — после resume остановлен
  const r2 = runner(c, { fake: createFakeAdapter({ delayMs: 0 }) }, () => 2);
  const e2 = await r2.start(c.pid, { engine: "fake", model: "m", size: 5 });
  const r3 = runner(c, {});
  r3.resume();
  assert.equal(r3.view(e2.id)!.status, "stopped");
  assert.match(r3.view(e2.id)!.reason, /перезапущен/);
  await r2.stopAll();
});
