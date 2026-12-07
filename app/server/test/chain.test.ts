import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent, LensFinding } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents, listTasks, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import {
  CHAIN_LINK_NOTE,
  chainBaseOf,
  chainComplexity,
  chainMiddle,
  chainModeOf,
  depsState,
  scopeConflict,
  setChainMode,
  takeBlocker,
} from "../src/core/rules.ts";
import { chainLensesFor, createLensRunner, lensesFor } from "../src/core/lenses.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { git, gitOk } from "../src/git/exec.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import { chainMergePlan, chainStartBranch } from "../src/runner/chain.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { prepareWorktree } from "../src/runner/worker-context.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

const T0 = "2026-12-01 10:00";
const passed = { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) };

/** Поддельная линза: отвечает находками answer(lens, раунд) JSON-массивом; задания складывает в jobs. */
function lensEngine(answer: (lens: string, round: number) => LensFinding[]) {
  const jobs: EngineJob[] = [];
  const rounds = new Map<string, number>();
  const adapter: EngineAdapter = {
    name: "fake",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      const lens = job.agent.replace(/^lens-/, "");
      const n = (rounds.get(lens) ?? 0) + 1;
      rounds.set(lens, n);
      yield { type: "text", text: "```json\n" + JSON.stringify(answer(lens, n)) + "\n```" };
      yield { type: "end", exit_code: 0 };
    },
  };
  return { adapter, jobs };
}

async function setup(t: { after: (fn: () => void) => void }, project: Record<string, unknown> = { chain_mode: true }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-chain-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, ...project }), T0).id;
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => T0 });
  const queue = createMergeQueue({ db, board });
  // у всех звеньев общий shared.txt: в режиме цепочки пересечение со звеньями стопки не мешает
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: ["shared.txt", `${id}.txt`], ...extra }));
  // контекст исполнителя — ровно то, что читает prepareWorktree и хук before_run
  const ctx = {
    db, board, pid, name: "dev-1", repo, signal: new AbortController().signal, opts: { log: () => {} },
  } as unknown as WorkerCtx;
  // подготовить рабочую копию так же, как исполнитель (prepareWorktree); null — задача ушла на паузу
  const prepare = async (id: string) => {
    board.take(pid, id, "dev-1");
    return prepareWorktree(ctx, id, getProject(db, pid)!);
  };
  // взять задачу: копия — через prepareWorktree; base — какую ветку выбрал режим цепочки
  const take = async (id: string) => {
    const r = await prepare(id);
    assert.ok(r, `${id}: рабочая копия не подготовлена — ${getTask(db, pid, id)?.hold_reason}`);
    return { base: await chainStartBranch(db, getProject(db, pid)!, id), wt: r.wt };
  };
  const commit = async (wt: string, file: string, text: string) => {
    fs.appendFileSync(path.join(wt, file), text);
    await gitOk(wt, ["add", "."]);
    await gitOk(wt, ["commit", "-q", "-m", `${file}: ${text.trim()}`]);
  };
  const close = (id: string) => board.done(pid, id, { force: true, review: false, lenses: true, guards: passed });
  const all = () => listTasks(db, pid);
  const task = (id: string) => getTask(db, pid, id)!;
  const notes = (id: string) => listEvents(db, pid, id).map((e) => e.text);
  return { repo, db, pid, bus, board, queue, mk, prepare, take, commit, close, all, task, notes };
}

const finding = (p: string): LensFinding => ({ lens: "errors", path: p, line: 1, severity: "major", text: "нет проверки на пустую строку" });

test("chain_mode: настройка необязательна, читается и пишется; в режиме PR цепочка выключена", async (t) => {
  const s = await setup(t, {});
  assert.equal(getProject(s.db, s.pid)!.chain_mode, undefined);
  assert.equal(chainModeOf(s.pid), false);
  assert.equal(updateProject(s.db, s.pid, { chain_mode: true })!.chain_mode, true);
  assert.equal(chainModeOf(s.pid), true);
  updateProject(s.db, s.pid, { merge_mode: "pr" });
  assert.equal(chainModeOf(s.pid), false);
  assert.equal(updateProject(s.db, s.pid, { merge_mode: "local", chain_mode: false })!.chain_mode, undefined);
  assert.equal(chainModeOf(s.pid), false);
});

test("без chain_mode зависимая ждёт слияния, рабочая копия — от main", async (t) => {
  const s = await setup(t, {});
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  const a = await s.take("SPR-1-X-A");
  assert.equal(a.base, "main");
  await s.commit(a.wt, "shared.txt", "a\n");
  await s.close("SPR-1-X-A");
  assert.match(takeBlocker(s.task("SPR-1-X-B"), s.all()) ?? "", /ждёт слияния SPR-1-X-A/);
  assert.equal(depsState(s.task("SPR-1-X-B"), s.all()).chain, undefined);
  // закрытая невлитая A держит общий shared.txt: без режима цепочки это конфликт scope
  assert.equal(scopeConflict(s.task("SPR-1-X-B"), s.all()), "SPR-1-X-A");
  assert.ok(!s.notes("SPR-1-X-A").includes(CHAIN_LINK_NOTE));
  assert.equal(chainMergePlan(s.task("SPR-1-X-A"), s.all()), null);
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-A")).result, "merged");
});

test("цепочка целиком: звено без линз, вершина от ветки звена, возврат линзами, одно слияние", async (t) => {
  const s = await setup(t);
  // линзы — настоящий createLensRunner: errors в первом раунде находит замечание в shared.txt, дальше чисто
  const eng = lensEngine((lens, round) => (lens === "errors" && round === 1 ? [finding("shared.txt")] : []));
  const lenses = createLensRunner({ db: s.db, board: s.board, bus: s.bus, engines: { fake: eng.adapter } });
  const runLenses = (id: string) => lenses.run(s.pid, id, { engine: "fake", signal: new AbortController().signal });
  s.mk("SPR-1-X-A", { complexity: "hard" });
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"], complexity: "easy" });
  // A: от main, закрыта — над ней в стопке встанет B (new), поэтому линз нет и слияние ждёт
  const a = await s.take("SPR-1-X-A");
  assert.equal(a.base, "main");
  await s.commit(a.wt, "shared.txt", "a\n");
  // как после рестарта: флаг режима пуст до чтения проекта — done читает проект до правил цепочки
  setChainMode(s.pid, false);
  await s.close("SPR-1-X-A");
  assert.equal(s.task("SPR-1-X-A").lenses_pending, undefined);
  assert.ok(s.notes("SPR-1-X-A").includes(CHAIN_LINK_NOTE));
  const waitA = await s.queue.mergeOne(s.pid, "SPR-1-X-A");
  assert.equal(waitA.result, "skipped");
  assert.match(waitA.message, /звено цепочки.*SPR-1-X-B \(new\)/);
  assert.equal(s.task("SPR-1-X-A").merged, undefined);

  // B берётся сразу, хотя A не влита и делит с ней shared.txt; копия — от task/A, коммиты A внутри
  const b0 = s.task("SPR-1-X-B");
  assert.equal(takeBlocker(b0, s.all()), null);
  assert.equal(scopeConflict(b0, s.all()), null);
  assert.deepEqual(depsState(b0, s.all()), { waiting: [], unmerged: ["SPR-1-X-A"], chain: "SPR-1-X-A" });
  const b = await s.take("SPR-1-X-B");
  assert.equal(b.base, "task/SPR-1-X-A");
  assert.equal(fs.readFileSync(path.join(b.wt, "shared.txt"), "utf8"), "a\n");
  await s.commit(b.wt, "shared.txt", "b\n");

  // B — конец цепочки: линзы со сложностью всей стопки (B easy, A hard); у одной B (easy) линз не было бы
  const project = getProject(s.db, s.pid)!;
  assert.deepEqual(lensesFor(project, s.task("SPR-1-X-B")), []);
  assert.equal(chainComplexity(s.task("SPR-1-X-B"), s.all()), "hard");
  assert.deepEqual(chainLensesFor(project, s.task("SPR-1-X-B"), s.all()), ["security", "errors", "tests"]);
  await s.close("SPR-1-X-B");
  assert.equal(s.task("SPR-1-X-B").lenses_pending, true);
  const waitLens = await s.queue.mergeOne(s.pid, "SPR-1-X-A");
  assert.match(waitLens.message, /SPR-1-X-B \(линзы\)/);

  // раннер линз тоже считает сложность по стопке: запускает все три линзы, они нашли замечание — оно у вершины
  assert.deepEqual((await runLenses("SPR-1-X-B")).findings, [finding("shared.txt")]);
  assert.deepEqual(eng.jobs.map((j) => j.agent).sort(), ["lens-errors", "lens-security", "lens-tests"]);
  assert.equal(s.task("SPR-1-X-B").status, "new");
  assert.match(getTaskDetail(s.db, s.pid, "SPR-1-X-B")!.body, /нет проверки на пустую строку/);
  assert.equal(s.task("SPR-1-X-A").status, "done");
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-A")).result, "skipped");

  // исправление в той же ветке, линзы чисты — слияние один раз: вершина в main, A помечена влитой
  const again = await s.take("SPR-1-X-B");
  assert.equal(again.wt, b.wt);
  await s.commit(b.wt, "shared.txt", "fix\n");
  await s.close("SPR-1-X-B");
  assert.deepEqual((await runLenses("SPR-1-X-B")).findings, []);
  assert.equal(eng.jobs.length, 6);
  assert.equal(s.task("SPR-1-X-B").lenses_pending, undefined);
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-B");
  assert.equal(r.result, "merged", r.message);
  const a1 = s.task("SPR-1-X-A");
  const b1 = s.task("SPR-1-X-B");
  assert.ok(b1.merged && b1.merged !== "-");
  assert.equal(a1.merged, b1.merged);
  assert.ok(s.notes("SPR-1-X-A").some((n) => n.includes("влита в составе цепочки вместе с SPR-1-X-B")));
  const main = (await gitOk(s.repo, ["show", "main:shared.txt"])).stdout;
  assert.equal(main, "a\nb\nfix\n");
  // порядок в истории main: коммит A раньше коммитов B
  const log = (await gitOk(s.repo, ["log", "--format=%s", "--reverse", "main"])).stdout.split("\n");
  assert.ok(log.indexOf("shared.txt: a") < log.indexOf("shared.txt: b"));
  // ветки и рабочие копии звеньев убраны
  assert.equal((await git(s.repo, ["rev-parse", "--verify", "-q", "refs/heads/task/SPR-1-X-A"])).code, 1);
  assert.equal((await git(s.repo, ["rev-parse", "--verify", "-q", "refs/heads/task/SPR-1-X-B"])).code, 1);
});

test("слияние звена в конце цепочки вливает вершину: mergeAll сводит стопку из трёх в одно слияние", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  s.mk("SPR-1-X-C", { depends_on: ["SPR-1-X-B"] });
  for (const id of ["SPR-1-X-A", "SPR-1-X-B", "SPR-1-X-C"]) {
    const w = await s.take(id);
    await s.commit(w.wt, `${id}.txt`, id + "\n");
    await s.close(id);
  }
  assert.equal(chainBaseOf(s.task("SPR-1-X-C"), s.all()), "SPR-1-X-B");
  assert.ok(s.notes("SPR-1-X-B").includes(CHAIN_LINK_NOTE));
  assert.ok(!s.notes("SPR-1-X-C").includes(CHAIN_LINK_NOTE));
  // звено под вершиной с идущими линзами держит слияние вершины
  updateTask(s.db, s.pid, "SPR-1-X-A", { lenses_pending: true });
  assert.deepEqual(chainMergePlan(s.task("SPR-1-X-C"), s.all()), { wait: "SPR-1-X-C — звено цепочки: ждёт SPR-1-X-A (done)" });
  updateTask(s.db, s.pid, "SPR-1-X-A", { lenses_pending: false });
  const out = await s.queue.mergeAll(s.pid);
  // A первая по времени: её проход вливает вершину C; B и C уже влиты — второй раз не берутся
  assert.deepEqual(out.map((r) => [r.id, r.result]), [["SPR-1-X-A", "merged"]]);
  assert.match(out[0]!.message, /в составе цепочки \(SPR-1-X-C\)/);
  for (const id of ["SPR-1-X-A", "SPR-1-X-B", "SPR-1-X-C"]) assert.ok(s.task(id).merged, id);
  // вершина влита git-слиянием первой, звенья под ней помечены от корня к вершине
  const mergedAt = (id: string) => listEvents(s.db, s.pid, id).find((e) => e.kind === "merged")!.id;
  assert.ok(mergedAt("SPR-1-X-C") < mergedAt("SPR-1-X-A"));
  assert.ok(mergedAt("SPR-1-X-A") < mergedAt("SPR-1-X-B"));
  for (const id of ["SPR-1-X-A", "SPR-1-X-B", "SPR-1-X-C"]) {
    assert.equal((await gitOk(s.repo, ["show", `main:${id}.txt`])).stdout, id + "\n");
  }
});

test("пауза среднего звена: следующее идёт от его ветки, низ не вливается; при снятии паузы ждёт до закрытия", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  s.mk("SPR-1-X-C", { depends_on: ["SPR-1-X-B"] });
  for (const id of ["SPR-1-X-A", "SPR-1-X-B"]) {
    const w = await s.take(id);
    await s.commit(w.wt, `${id}.txt`, id + "\n");
    await s.close(id);
  }
  // B закрыта, но владелец ставит её на паузу: в режиме цепочки C не стоит — идёт от task/B; A всё равно ждёт B
  s.board.hold(s.pid, "SPR-1-X-B", "владелец нашёл ошибку");
  const c0 = s.task("SPR-1-X-C");
  assert.equal(chainBaseOf(c0, s.all()), "SPR-1-X-B");
  assert.equal(takeBlocker(c0, s.all()), null);
  assert.deepEqual(depsState(c0, s.all()), { waiting: [], unmerged: [], paused: ["SPR-1-X-B"], chain: "SPR-1-X-B" });
  assert.equal(await chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-X-C"), "task/SPR-1-X-B");
  const waitA = await s.queue.mergeOne(s.pid, "SPR-1-X-A");
  assert.equal(waitA.result, "skipped");
  assert.match(waitA.message, /SPR-1-X-B \(hold\)/);
  assert.equal(s.task("SPR-1-X-A").merged, undefined);

  // пауза снята (B в new): теперь C ждёт до закрытия B; исправление B — снова от task/A; затем C — от исправленной B
  s.board.resume(s.pid, "SPR-1-X-B");
  assert.equal(chainBaseOf(s.task("SPR-1-X-C"), s.all()), null);
  assert.match(takeBlocker(s.task("SPR-1-X-C"), s.all()) ?? "", /ждёт: SPR-1-X-B/);
  const b = await s.take("SPR-1-X-B");
  assert.equal(b.base, "task/SPR-1-X-A");
  await s.commit(b.wt, "SPR-1-X-B.txt", "fixed\n");
  await s.close("SPR-1-X-B");
  const c = await s.take("SPR-1-X-C");
  assert.equal(c.base, "task/SPR-1-X-B");
  assert.equal(fs.readFileSync(path.join(c.wt, "SPR-1-X-B.txt"), "utf8"), "SPR-1-X-B\nfixed\n");
  await s.commit(c.wt, "SPR-1-X-C.txt", "c\n");
  await s.close("SPR-1-X-C");
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-C");
  assert.equal(r.result, "merged", r.message);
  for (const id of ["SPR-1-X-A", "SPR-1-X-B"]) assert.ok(s.task(id).merged, id);
});

test("вершина в работе, звено под ней вернули на паузу: вершина не вливает незакрытое звено", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  const a = await s.take("SPR-1-X-A");
  await s.commit(a.wt, "SPR-1-X-A.txt", "a\n");
  await s.close("SPR-1-X-A");
  const b = await s.take("SPR-1-X-B");
  await s.commit(b.wt, "SPR-1-X-B.txt", "b\n");
  s.board.hold(s.pid, "SPR-1-X-A", "в A ошибка");
  await s.close("SPR-1-X-B");
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-B");
  assert.equal(r.result, "skipped");
  assert.match(r.message, /ждёт SPR-1-X-A \(hold\)/);
  assert.equal(s.task("SPR-1-X-B").merged, undefined);
  assert.equal((await git(s.repo, ["show", "main:SPR-1-X-A.txt"])).code, 128);

  // A исправлена в своей ветке после того, как B начали от неё: B вливается, A — отдельным слиянием
  s.board.resume(s.pid, "SPR-1-X-A");
  // закрытая B над A делит с ней shared.txt: в цепочке это не конфликт scope, без режима — конфликт
  assert.equal(scopeConflict(s.task("SPR-1-X-A"), s.all()), null);
  updateProject(s.db, s.pid, { chain_mode: false });
  assert.equal(scopeConflict(s.task("SPR-1-X-A"), s.all()), "SPR-1-X-B");
  updateProject(s.db, s.pid, { chain_mode: true });
  const a2 = await s.take("SPR-1-X-A");
  await s.commit(a2.wt, "SPR-1-X-A.txt", "fix\n");
  await s.close("SPR-1-X-A");
  const r2 = await s.queue.mergeOne(s.pid, "SPR-1-X-A");
  assert.equal(r2.result, "merged", r2.message);
  assert.ok(s.task("SPR-1-X-B").merged);
  assert.ok(s.task("SPR-1-X-A").merged);
  assert.ok(s.notes("SPR-1-X-A").some((n) => n.startsWith("после вершины цепочки SPR-1-X-B — отдельное слияние: merged")));
  assert.equal((await gitOk(s.repo, ["show", "main:SPR-1-X-A.txt"])).stdout, "a\nfix\n");
});

test("две невлитые зависимости на разных ветках — ждут; в одной стопке — вершина стопки", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  // D — независимая ветка со своими файлами
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-D", { scope: ["SPR-1-X-D.txt"] });
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  s.mk("SPR-1-X-C", { depends_on: ["SPR-1-X-A", "SPR-1-X-B"] });
  s.mk("SPR-1-X-E", { depends_on: ["SPR-1-X-A", "SPR-1-X-D"] });
  for (const id of ["SPR-1-X-A", "SPR-1-X-D"]) {
    const w = await s.take(id);
    await s.commit(w.wt, `${id}.txt`, id + "\n");
    await s.close(id);
  }
  const e = s.task("SPR-1-X-E");
  assert.equal(chainBaseOf(e, s.all()), null);
  assert.match(takeBlocker(e, s.all()) ?? "", /ждёт слияния SPR-1-X-A SPR-1-X-D/);
  // E не встаёт в стопку: D не держит слияние ради неё и закрылась без пометки звена
  assert.ok(!s.notes("SPR-1-X-D").includes(CHAIN_LINK_NOTE));
  assert.equal((await s.queue.mergeOne(s.pid, "SPR-1-X-D")).result, "merged");
  const b = await s.take("SPR-1-X-B");
  await s.commit(b.wt, "SPR-1-X-B.txt", "b\n");
  await s.close("SPR-1-X-B");
  assert.equal(chainBaseOf(s.task("SPR-1-X-C"), s.all()), "SPR-1-X-B");
  // E теперь зависит от одной невлитой A (D влита) — встанет на A
  assert.equal(chainBaseOf(s.task("SPR-1-X-E"), s.all()), "SPR-1-X-A");
});

test("chainMiddle: черновик и архивная зависимая не делают звено промежуточным; без режима — никогда", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-X-A");
  s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-X-B", title: "b", scope: ["b.txt"], depends_on: ["SPR-1-X-A"], draft: true }));
  s.board.take(s.pid, "SPR-1-X-A", "dev-1");
  assert.equal(chainMiddle(s.task("SPR-1-X-A"), s.all()), false);
  s.mk("SPR-1-X-C", { depends_on: ["SPR-1-X-A"] });
  assert.equal(chainMiddle(s.task("SPR-1-X-A"), s.all()), true);
  s.board.archive(s.pid, "SPR-1-X-C", "не нужна", "owner");
  assert.equal(chainMiddle(s.task("SPR-1-X-A"), s.all()), false);
  s.mk("SPR-1-X-D", { depends_on: ["SPR-1-X-A"] });
  assert.equal(chainMiddle(s.task("SPR-1-X-A"), s.all()), true);
  // зависимая на проверке (review) тоже делает звено промежуточным
  updateTask(s.db, s.pid, "SPR-1-X-D", { status: "review" });
  assert.equal(chainMiddle(s.task("SPR-1-X-A"), s.all()), true);
  updateProject(s.db, s.pid, { chain_mode: false });
  assert.equal(chainMiddle(s.task("SPR-1-X-A"), s.all()), false);
});

test("ветки открытого звена нет: задача на паузе с причиной, а не рабочая копия от main", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  const a = await s.take("SPR-1-X-A");
  await s.commit(a.wt, "SPR-1-X-A.txt", "a\n");
  await s.close("SPR-1-X-A");
  await gitOk(s.repo, ["worktree", "remove", "--force", a.wt]);
  await gitOk(s.repo, ["branch", "-D", "task/SPR-1-X-A"]);
  assert.equal(chainBaseOf(s.task("SPR-1-X-B"), s.all()), "SPR-1-X-A");
  await assert.rejects(chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-X-B"), /ветки task\/SPR-1-X-A нет/);
  assert.equal(await s.prepare("SPR-1-X-B"), null);
  const b = s.task("SPR-1-X-B");
  assert.equal(b.status, "hold");
  assert.match(b.hold_reason ?? "", /звено цепочки SPR-1-X-A не влито, а ветки task\/SPR-1-X-A нет/);
  assert.equal(fs.existsSync(taskWorktree(s.repo, "SPR-1-X-B")), false);
});

test("вершина не прошла проверку на сведённом дереве: звено не вливается, вершина возвращена", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"], check: "exit 1" });
  for (const id of ["SPR-1-X-A", "SPR-1-X-B"]) {
    const w = await s.take(id);
    await s.commit(w.wt, `${id}.txt`, id + "\n");
    await s.close(id);
  }
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-A");
  assert.equal(r.result, "skipped");
  assert.match(r.message, /^звено цепочки: вершина SPR-1-X-B не влита — после слияния с основной веткой проверка не проходит/);
  assert.equal(s.task("SPR-1-X-A").merged, undefined);
  assert.equal(s.task("SPR-1-X-A").status, "done");
  assert.equal(s.task("SPR-1-X-B").merged, undefined);
  assert.equal(s.task("SPR-1-X-B").status, "new");
  assert.equal((await git(s.repo, ["show", "main:SPR-1-X-A.txt"])).code, 128);
  // вершина снова в работе — звено ждёт её
  assert.match((await s.queue.mergeOne(s.pid, "SPR-1-X-A")).message, /ждёт SPR-1-X-B \(new\)/);
});
