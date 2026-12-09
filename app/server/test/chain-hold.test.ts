import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { getTask, listTasks, updateTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import {
  chainBaseOf,
  depsState,
  isLanded,
  isMerged,
  pickNext,
  scopeConflict,
  setChainMode,
  takeBlocker,
} from "../src/core/rules.ts";
import { git, gitOk } from "../src/git/exec.ts";
import { ChainBranchMissing, chainMergePlan, chainStartBranch } from "../src/runner/chain.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { prepareWorktree } from "../src/runner/worker-context.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

const T0 = "2026-12-07 16:00";
const passed = { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) };
const P = "SPR-1-X-EPIC";
const K = "SPR-1-X-CONTRACT";
const S1 = "SPR-1-X-S1";
const S2 = "SPR-1-X-S2";
const S3 = "SPR-1-X-S3";

async function setup(t: { after: (fn: () => void) => void }, project: Record<string, unknown> = { chain_mode: true, review_lenses: [] }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-chain-hold-")));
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
  t.after(() => setChainMode(pid, false));
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => T0 });
  const queue = createMergeQueue({ db, board });
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: [`${id}.txt`], ...extra }));
  const ctx = {
    db, board, pid, name: "dev-1", repo, signal: new AbortController().signal, opts: { log: () => {} },
  } as unknown as WorkerCtx;
  const take = async (id: string) => {
    board.take(pid, id, "dev-1");
    const base = await chainStartBranch(db, getProject(db, pid)!, id);
    const r = await prepareWorktree(ctx, id, getProject(db, pid)!);
    assert.ok(r, `${id}: рабочая копия не подготовлена — ${getTask(db, pid, id)?.hold_reason}`);
    return { base, wt: r.wt };
  };
  const commit = async (wt: string, file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
    fs.appendFileSync(path.join(wt, file), text);
    await gitOk(wt, ["add", "."]);
    await gitOk(wt, ["commit", "-q", "-m", `${file}: ${text.trim()}`]);
  };
  const close = (id: string) => board.done(pid, id, { force: true, review: false, lenses: true, guards: passed });
  const all = () => listTasks(db, pid);
  const task = (id: string) => getTask(db, pid, id)!;
  const show = async (ref: string, file: string) => {
    const r = await git(repo, ["show", `${ref}:${file}`]);
    return r.code === 0 ? r.stdout : null;
  };
  return { repo, db, pid, board, queue, mk, take, commit, close, all, task, show };
}

test("большая задача в chain_mode: контракт влит в ветку родителя — все 3 сестры проходят takeBlocker одновременно, даже когда две уже в work", async (t) => {
  const s = await setup(t);
  s.mk(P, { scope: ["app/**"] });
  s.mk(K, { parent_id: P, scope: ["contract.ts"] });
  s.mk(S1, { parent_id: P, depends_on: [K], scope: ["s1.ts"] });
  s.mk(S2, { parent_id: P, depends_on: [K], scope: ["s2.ts"] });
  s.mk(S3, { parent_id: P, depends_on: [K], scope: ["s3.ts"] });

  const k = await s.take(K);
  assert.equal(k.base, `task/${P}`);
  await s.commit(k.wt, "contract.ts", "export type Api = { ok: true };\n");
  await s.close(K);
  const r = await s.queue.mergeOne(s.pid, K);
  assert.equal(r.result, "merged", r.message);
  assert.ok(isLanded(s.task(K)));
  assert.equal(isMerged(s.task(K)), false, "контракт не влит в main, только в ветку родителя");

  // все три сестры доступны сразу
  for (const id of [S1, S2, S3]) {
    assert.equal(takeBlocker(s.task(id), s.all()), null, id);
    assert.deepEqual(depsState(s.task(id), s.all()), { waiting: [], unmerged: [] }, id);
  }
  // две уходят в work — третья по-прежнему проходит takeBlocker и стартует от ветки родителя с контрактом
  const w1 = await s.take(S1);
  const w2 = await s.take(S2);
  assert.equal(s.task(S1).status, "work");
  assert.equal(s.task(S2).status, "work");
  assert.equal(takeBlocker(s.task(S3), s.all()), null);
  assert.equal(pickNext(s.all())?.id, S3);
  const w3 = await s.take(S3);
  for (const w of [w1, w2, w3]) {
    assert.equal(w.base, `task/${P}`);
    assert.equal(fs.readFileSync(path.join(w.wt, "contract.ts"), "utf8"), "export type Api = { ok: true };\n");
  }
});

test("большая задача: сестра-контракт в hold — зависимая берётся от task/<контракт> и получает его коммит", async (t) => {
  const s = await setup(t);
  s.mk(P, { scope: ["app/**"] });
  s.mk(K, { parent_id: P, scope: ["contract.ts"] });
  s.mk(S1, { parent_id: P, depends_on: [K], scope: ["s1.ts"] });
  s.mk(S2, { parent_id: P, depends_on: [K], scope: ["s2.ts"] });

  const k = await s.take(K);
  await s.commit(k.wt, "contract.ts", "export const v = 1;\n");
  s.board.hold(s.pid, K, "вопрос владельцу по контракту");

  assert.equal(chainBaseOf(s.task(S1), s.all()), K);
  assert.deepEqual(depsState(s.task(S1), s.all()), { waiting: [], unmerged: [], paused: [K], chain: K });
  assert.equal(takeBlocker(s.task(S1), s.all()), null);
  assert.equal(pickNext(s.all())?.id, S1);

  // после рестарта флаг chainModeOf пуст — chainStartBranch сам читает проект до правил
  const project = getProject(s.db, s.pid)!;
  setChainMode(s.pid, false);
  assert.equal(await chainStartBranch(s.db, project, S1), `task/${K}`);

  const w1 = await s.take(S1);
  assert.equal(w1.base, `task/${K}`);
  assert.equal(fs.readFileSync(path.join(w1.wt, "contract.ts"), "utf8"), "export const v = 1;\n");

  // вторая сестра тоже берётся параллельно от task/<контракт>
  assert.equal(takeBlocker(s.task(S2), s.all()), null);
  const w2 = await s.take(S2);
  assert.equal(w2.base, `task/${K}`);
  assert.equal(fs.readFileSync(path.join(w2.wt, "contract.ts"), "utf8"), "export const v = 1;\n");
});

test("большая задача: зависимая закрыта, пока контракт в hold — merge skipped, ветка родителя пуста; контракт закрыт и влит — зависимая вливается", async (t) => {
  const s = await setup(t);
  s.mk(P, { scope: ["app/**"] });
  s.mk(K, { parent_id: P, scope: ["contract.ts"] });
  s.mk(S1, { parent_id: P, depends_on: [K], scope: ["s1.ts", "contract.ts"] });

  const mainHead = (await gitOk(s.repo, ["rev-parse", "main"])).stdout.trim();
  const k = await s.take(K);
  await s.commit(k.wt, "contract.ts", "export const v = 1;\n");
  s.board.hold(s.pid, K, "нужно уточнить поле");

  const w1 = await s.take(S1);
  assert.equal(w1.base, `task/${K}`);
  await s.commit(w1.wt, "s1.ts", "import { v } from './contract';\nexport const x = v;\n");
  await s.close(S1);

  // пока K на паузе, слияние S1 пропускается, а в ветке родителя коммитов нет
  const skipHold = await s.queue.mergeOne(s.pid, S1);
  assert.equal(skipHold.result, "skipped");
  assert.match(skipHold.message, new RegExp(`ждёт звено ${K} \\(hold\\) — стартовала от его ветки`));
  assert.equal(s.task(S1).merged, undefined);
  assert.equal((await gitOk(s.repo, ["rev-parse", `task/${P}`])).stdout.trim(), mainHead);
  assert.equal(await s.show(`task/${P}`, "contract.ts"), null);
  assert.equal(await s.show(`task/${P}`, "s1.ts"), null);

  // K снята с паузы — закрытая S1 не мешает ей по scope, но слияние S1 всё равно ждёт влития K
  s.board.resume(s.pid, K);
  assert.equal(scopeConflict(s.task(K), s.all()), null);
  const k2 = await s.take(K);
  const skipWork = await s.queue.mergeOne(s.pid, S1);
  assert.equal(skipWork.result, "skipped");
  assert.match(skipWork.message, new RegExp(`ждёт звено ${K} \\(work\\)`));
  await s.commit(k2.wt, "contract.ts", "export const v2 = 2;\n");
  await s.close(K);

  // K закрыта (done), но ещё не влита в ветку родителя — S1 всё ещё ждёт
  const skipDone = await s.queue.mergeOne(s.pid, S1);
  assert.equal(skipDone.result, "skipped");
  assert.match(skipDone.message, new RegExp(`ждёт звено ${K} \\(done\\)`));
  assert.equal(await s.show(`task/${P}`, "s1.ts"), null);

  // K влита в ветку родителя — следующая попытка вливает S1 (и закрывает родителя в main)
  const rk = await s.queue.mergeOne(s.pid, K);
  assert.equal(rk.result, "merged", rk.message);
  assert.ok(isLanded(s.task(K)));
  assert.equal(await s.show(`task/${P}`, "contract.ts"), "export const v = 1;\nexport const v2 = 2;\n");

  const rs1 = await s.queue.mergeOne(s.pid, S1);
  assert.equal(rs1.result, "merged", rs1.message);
  assert.ok(isMerged(s.task(P)), "родитель влит в main после последней подзадачи");
  assert.equal(await s.show("main", "contract.ts"), "export const v = 1;\nexport const v2 = 2;\n");
  assert.equal(await s.show("main", "s1.ts"), "import { v } from './contract';\nexport const x = v;\n");
});

test("обычная цепочка (не большая задача): звено в hold — зависимая стартует от task/<звено>, chainMergePlan ждёт до закрытия звена", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-X-A", { scope: ["shared.txt", "a.txt"] });
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"], scope: ["shared.txt", "b.txt"] });

  const a = await s.take("SPR-1-X-A");
  await s.commit(a.wt, "a.txt", "a1\n");
  s.board.hold(s.pid, "SPR-1-X-A", "вопрос по А");

  assert.equal(chainBaseOf(s.task("SPR-1-X-B"), s.all()), "SPR-1-X-A");
  assert.deepEqual(depsState(s.task("SPR-1-X-B"), s.all()), {
    waiting: [],
    unmerged: [],
    paused: ["SPR-1-X-A"],
    chain: "SPR-1-X-A",
  });
  assert.equal(takeBlocker(s.task("SPR-1-X-B"), s.all()), null);

  const b = await s.take("SPR-1-X-B");
  assert.equal(b.base, "task/SPR-1-X-A");
  assert.equal(fs.readFileSync(path.join(b.wt, "a.txt"), "utf8"), "a1\n");
  await s.commit(b.wt, "b.txt", "b1\n");
  await s.close("SPR-1-X-B");

  // пока A в hold, chainMergePlan и mergeOne ждут её, main не тронут
  const planWait = chainMergePlan(s.task("SPR-1-X-B"), s.all());
  assert.ok(planWait && "wait" in planWait);
  assert.match(planWait.wait, /SPR-1-X-A \(hold\)/);
  const skipB = await s.queue.mergeOne(s.pid, "SPR-1-X-B");
  assert.equal(skipB.result, "skipped");
  assert.match(skipB.message, /SPR-1-X-A \(hold\)/);
  assert.equal(await s.show("main", "a.txt"), null);
  assert.equal(await s.show("main", "b.txt"), null);

  // A исправлена и закрыта — chainMergePlan отдаёт стопку, оба звена вливаются в main
  s.board.resume(s.pid, "SPR-1-X-A");
  const a2 = await s.take("SPR-1-X-A");
  await s.commit(a2.wt, "a.txt", "a2\n");
  await s.close("SPR-1-X-A");

  const planOk = chainMergePlan(s.task("SPR-1-X-B"), s.all());
  assert.ok(planOk && "stacks" in planOk);
  assert.equal(planOk.stacks[0]!.tip.id, "SPR-1-X-B");
  assert.deepEqual(planOk.stacks[0]!.below.map((x) => x.id), ["SPR-1-X-A"]);

  const merged = await s.queue.mergeOne(s.pid, "SPR-1-X-B");
  assert.equal(merged.result, "merged", merged.message);
  assert.ok(isMerged(s.task("SPR-1-X-A")));
  assert.ok(isMerged(s.task("SPR-1-X-B")));
  assert.equal(await s.show("main", "a.txt"), "a1\na2\n");
  assert.equal(await s.show("main", "b.txt"), "b1\n");
});

test("звено на паузе без ветки (нет ни одного коммита): старт без ChainBranchMissing от родителя, основы звена или main", async (t) => {
  const s = await setup(t);
  // 1. Большая задача: K поставлена на паузу до первого взятия (ветки task/K нет) → S1 идёт от task/<родитель>
  s.mk(P, { scope: ["app/**"] });
  s.mk(K, { parent_id: P, scope: ["k.txt"] });
  s.mk(S1, { parent_id: P, depends_on: [K], scope: ["s1.txt"] });
  s.board.hold(s.pid, K, "уточнить до старта");
  const s1 = await s.take(S1);
  assert.equal(s1.base, `task/${P}`);

  // 2. Цепочка из двух сестёр на паузе: у первой ветка есть, у второй нет → третья идёт от первой
  s.mk("SPR-1-X-K1", { parent_id: P, scope: ["k1.txt"] });
  s.mk("SPR-1-X-K2", { parent_id: P, depends_on: ["SPR-1-X-K1"], scope: ["k2.txt"] });
  s.mk("SPR-1-X-K3", { parent_id: P, depends_on: ["SPR-1-X-K2"], scope: ["k3.txt"] });
  const k1 = await s.take("SPR-1-X-K1");
  await s.commit(k1.wt, "k1.txt", "k1\n");
  s.board.hold(s.pid, "SPR-1-X-K1", "пауза 1");
  s.board.hold(s.pid, "SPR-1-X-K2", "пауза 2 без ветки");
  assert.equal(chainBaseOf(s.task("SPR-1-X-K3"), s.all()), "SPR-1-X-K2");
  assert.equal(await chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-X-K3"), "task/SPR-1-X-K1");

  // 3. Обычная цепочка: A (hold без ветки) → B стартует от main без ChainBranchMissing
  s.mk("SPR-1-X-A", { scope: ["a.txt"] });
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"], scope: ["b.txt"] });
  s.board.hold(s.pid, "SPR-1-X-A", "пауза до старта");
  assert.equal(await chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-X-B"), "main");

  // 4. Обычная цепочка: C (done с веткой) → D (hold без ветки) → E стартует от task/C (основы D)
  s.mk("SPR-1-X-C", { scope: ["c.txt"] });
  s.mk("SPR-1-X-D", { depends_on: ["SPR-1-X-C"], scope: ["d.txt"] });
  s.mk("SPR-1-X-E", { depends_on: ["SPR-1-X-D"], scope: ["e.txt"] });
  const c = await s.take("SPR-1-X-C");
  await s.commit(c.wt, "c.txt", "c\n");
  await s.close("SPR-1-X-C");
  s.board.hold(s.pid, "SPR-1-X-D", "пауза до старта");
  assert.equal(chainBaseOf(s.task("SPR-1-X-E"), s.all()), "SPR-1-X-D");
  assert.equal(await chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-X-E"), "task/SPR-1-X-C");

  // Если ветку закрытого звена C под D удалить — это уже потеря коммитов C: ChainBranchMissing
  await gitOk(s.repo, ["worktree", "remove", "--force", c.wt]);
  await gitOk(s.repo, ["branch", "-D", "task/SPR-1-X-C"]);
  await assert.rejects(chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-X-E"), ChainBranchMissing);
});

test("без chain_mode зависимая от задачи в hold по-прежнему ждёт (waiting не пуст)", async (t) => {
  const s = await setup(t, { chain_mode: false, review_lenses: [] });
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  s.board.hold(s.pid, "SPR-1-X-A", "пауза");

  // строгий deepEqual: ни paused, ни chain в ответе нет
  assert.deepEqual(depsState(s.task("SPR-1-X-B"), s.all()), { waiting: ["SPR-1-X-A"], unmerged: [] });
  assert.match(takeBlocker(s.task("SPR-1-X-B"), s.all()) ?? "", /ждёт: SPR-1-X-A/);

  // то же для подзадачи большой задачи без chain_mode
  s.mk(P);
  s.mk(K, { parent_id: P });
  s.mk(S1, { parent_id: P, depends_on: [K] });
  s.board.hold(s.pid, K, "пауза");
  assert.deepEqual(depsState(s.task(S1), s.all()), { waiting: [K], unmerged: [] });
  assert.match(takeBlocker(s.task(S1), s.all()) ?? "", new RegExp(`ждёт: ${K}`));
});

test("зависимость в new, work или review по-прежнему держит зависимую (в обычной цепочке и в большой задаче)", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B", { depends_on: ["SPR-1-X-A"] });
  s.mk(P);
  s.mk(K, { parent_id: P });
  s.mk(S1, { parent_id: P, depends_on: [K] });

  for (const status of ["new", "work", "review"] as const) {
    updateTask(s.db, s.pid, "SPR-1-X-A", { status });
    assert.equal(chainBaseOf(s.task("SPR-1-X-B"), s.all()), null, `plain ${status}`);
    assert.deepEqual(depsState(s.task("SPR-1-X-B"), s.all()), { waiting: ["SPR-1-X-A"], unmerged: [] }, `plain ${status}`);
    assert.match(takeBlocker(s.task("SPR-1-X-B"), s.all()) ?? "", /ждёт: SPR-1-X-A/, `plain ${status}`);

    updateTask(s.db, s.pid, K, { status });
    assert.equal(chainBaseOf(s.task(S1), s.all()), null, `epic ${status}`);
    assert.deepEqual(depsState(s.task(S1), s.all()), { waiting: [K], unmerged: [] }, `epic ${status}`);
    assert.match(takeBlocker(s.task(S1), s.all()) ?? "", new RegExp(`ждёт: ${K}`), `epic ${status}`);
  }
});

test("границы: две независимые паузы на разных ветках и чужая большая задача держат зависимую", async (t) => {
  const s = await setup(t);
  // 1. Обычная цепочка: две независимые задачи в hold — нельзя выбрать одну ветку старта
  s.mk("SPR-1-X-A");
  s.mk("SPR-1-X-B");
  s.mk("SPR-1-X-C", { depends_on: ["SPR-1-X-A", "SPR-1-X-B"] });
  s.board.hold(s.pid, "SPR-1-X-A", "пауза A");
  s.board.hold(s.pid, "SPR-1-X-B", "пауза B");
  assert.equal(chainBaseOf(s.task("SPR-1-X-C"), s.all()), null);
  assert.deepEqual(depsState(s.task("SPR-1-X-C"), s.all()).waiting, ["SPR-1-X-A", "SPR-1-X-B"]);

  // 2. Большая задача: две независимые сестры в hold держат, чужая задача в hold тоже держит
  s.mk(P);
  s.mk("SPR-1-X-K1", { parent_id: P });
  s.mk("SPR-1-X-K2", { parent_id: P });
  s.mk("SPR-1-X-S1", { parent_id: P, depends_on: ["SPR-1-X-K1", "SPR-1-X-K2"] });
  s.mk("SPR-1-X-S2", { parent_id: P, depends_on: ["SPR-1-X-A"] });
  s.mk("SPR-1-X-SOLO", { depends_on: ["SPR-1-X-K1"] });
  s.board.hold(s.pid, "SPR-1-X-K1", "пауза K1");
  s.board.hold(s.pid, "SPR-1-X-K2", "пауза K2");
  assert.equal(chainBaseOf(s.task("SPR-1-X-S1"), s.all()), null);
  assert.deepEqual(depsState(s.task("SPR-1-X-S1"), s.all()).waiting, ["SPR-1-X-K1", "SPR-1-X-K2"]);
  // подзадача не стартует от внешней задачи в hold
  assert.equal(chainBaseOf(s.task("SPR-1-X-S2"), s.all()), null);
  assert.deepEqual(depsState(s.task("SPR-1-X-S2"), s.all()).waiting, ["SPR-1-X-A"]);
  // задача вне большой задачи не стартует от подзадачи в hold
  assert.equal(chainBaseOf(s.task("SPR-1-X-SOLO"), s.all()), null);
  assert.deepEqual(depsState(s.task("SPR-1-X-SOLO"), s.all()).waiting, ["SPR-1-X-K1"]);
});
