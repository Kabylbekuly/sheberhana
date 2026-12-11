import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent, LensFinding } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents, listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import {
  CHAIN_LINK_NOTE,
  LANDED_MARK,
  chainMiddle,
  depsState,
  isLanded,
  isMerged,
  parentBlocker,
  pickNext,
  scopeConflict,
  takeBlocker,
} from "../src/core/rules.ts";
import { createLensRunner } from "../src/core/lenses.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { git, gitOk } from "../src/git/exec.ts";
import type { ExecResult } from "../src/git/exec.ts";
import { advanceMain, setAdvancePauseMs } from "../src/git/merge.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import { chainStartBranch } from "../src/runner/chain.ts";
import { epicAfterDone } from "../src/runner/epic-worker.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { prepareWorktree } from "../src/runner/worker-context.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

const T0 = "2026-12-01 10:00";
const passed = { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) };
const P = "SPR-1-X-EPIC";
const A = "SPR-1-X-A";
const B = "SPR-1-X-B";
const C = "SPR-1-X-C";

/** Поддельная линза: отвечает находками answer(lens, раунд); задания складывает в jobs. */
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-epic-")));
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
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: [`${id}.txt`], strict_tests: true, ...extra }));
  // большая задача: родитель и подзадачи A → B, C независима; у каждой свой файл
  const epic = (extra: Record<string, Record<string, unknown>> = {}) => {
    mk(P, { scope: ["app/**"], ...extra[P] });
    mk(A, { parent_id: P, ...extra[A] });
    mk(B, { parent_id: P, depends_on: [A], ...extra[B] });
    mk(C, { parent_id: P, ...extra[C] });
  };
  const ctx = {
    db, board, pid, name: "dev-1", repo, signal: new AbortController().signal, opts: { log: () => {} },
  } as unknown as WorkerCtx;
  const take = async (id: string) => {
    board.take(pid, id, "dev-1");
    const r = await prepareWorktree(ctx, id, getProject(db, pid)!);
    assert.ok(r, `${id}: рабочая копия не подготовлена — ${getTask(db, pid, id)?.hold_reason}`);
    return { base: await chainStartBranch(db, getProject(db, pid)!, id), wt: r.wt };
  };
  const commit = async (wt: string, file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
    fs.appendFileSync(path.join(wt, file), text);
    await gitOk(wt, ["add", "."]);
    await gitOk(wt, ["commit", "-q", "-m", `${file}: ${text.trim()}`]);
  };
  const close = (id: string) => board.done(pid, id, { force: true, review: false, lenses: true, guards: passed });
  // взять, закоммитить свой файл, закрыть
  const work = async (id: string, file = `${id}.txt`, text = id + "\n") => {
    const w = await take(id);
    await commit(w.wt, file, text);
    await close(id);
    return w;
  };
  const all = () => listTasks(db, pid);
  const task = (id: string) => getTask(db, pid, id)!;
  const notes = (id: string) => listEvents(db, pid, id).map((e) => e.text);
  const show = async (ref: string, file: string) => {
    const r = await git(repo, ["show", `${ref}:${file}`]);
    return r.code === 0 ? r.stdout : null;
  };
  return { repo, db, pid, bus, board, queue, mk, epic, take, commit, close, work, all, task, notes, show };
}

test("большая задача: A и C стартуют от ветки родителя, B — после влития A в неё; все три в ветке родителя, main не тронут", async (t) => {
  // C — сложная: линзы родителя по сложности подзадач, поэтому после трёх влитий родитель ждёт линз, main цел
  const s = await setup(t, { chain_mode: true, check_fast: "git rev-parse --verify -q refs/heads/{main}" });
  s.epic({ [C]: { complexity: "hard", strict_security: true } });
  const mainBefore = (await gitOk(s.repo, ["rev-parse", "main"])).stdout.trim();

  // родитель исполнителем не берётся; A и C — да, B ждёт A
  assert.match(takeBlocker(s.task(P), s.all()) ?? "", /большая задача: своей работы у неё нет/);
  assert.equal(takeBlocker(s.task(A), s.all()), null);
  assert.equal(takeBlocker(s.task(C), s.all()), null);
  assert.match(takeBlocker(s.task(B), s.all()) ?? "", /ждёт: SPR-1-X-A/);
  assert.equal(pickNext(s.all())?.id, A);

  const a = await s.take(A);
  assert.equal(a.base, `task/${P}`);
  assert.ok((await git(s.repo, ["rev-parse", "--verify", "-q", `refs/heads/task/${P}`])).code === 0, "первая подзадача создала ветку родителя");
  const c = await s.take(C);
  assert.equal(c.base, `task/${P}`);
  await s.commit(a.wt, `${A}.txt`, "a\n");
  await s.close(A);
  // подзадача без линз (их смотрит родитель), заметка звена
  assert.equal(s.task(A).lenses_pending, undefined);
  assert.ok(s.notes(A).includes(CHAIN_LINK_NOTE));
  // закрытая, но ещё не влитая в ветку родителя A держит B
  assert.match(takeBlocker(s.task(B), s.all()) ?? "", /ждёт слияния SPR-1-X-A/);

  const r = await s.queue.mergeOne(s.pid, A);
  assert.equal(r.result, "merged", r.message);
  assert.match(r.message, /влита в task\/SPR-1-X-EPIC/);
  assert.ok(isLanded(s.task(A)));
  assert.ok(s.task(A).merged!.startsWith(LANDED_MARK));
  assert.equal(isMerged(s.task(A)), false);
  assert.equal(await s.show(`task/${P}`, `${A}.txt`), "a\n");
  assert.equal(await s.show("main", `${A}.txt`), null);
  assert.equal((await s.queue.mergeOne(s.pid, A)).result, "skipped");

  // B теперь берётся: A под ней в ветке родителя
  assert.deepEqual(depsState(s.task(B), s.all()), { waiting: [], unmerged: [] });
  assert.equal(takeBlocker(s.task(B), s.all()), null);
  const b = await s.take(B);
  assert.equal(b.base, `task/${P}`);
  assert.equal(fs.readFileSync(path.join(b.wt, `${A}.txt`), "utf8"), "a\n");
  await s.commit(b.wt, `${B}.txt`, "b\n");
  await s.close(B);
  assert.equal((await s.queue.mergeOne(s.pid, B)).result, "merged");

  await s.commit(c.wt, `${C}.txt`, "c\n");
  await s.close(C);
  assert.equal(s.task(C).lenses_pending, undefined, "у сложной подзадачи тоже нет своих линз");
  const rc = await s.queue.mergeOne(s.pid, C);
  assert.equal(rc.result, "merged", rc.message);
  assert.match(rc.message, /идут линзы большой задачи/);

  for (const id of [A, B, C]) {
    assert.equal(await s.show(`task/${P}`, `${id}.txt`), id.endsWith("A") ? "a\n" : id.endsWith("B") ? "b\n" : "c\n");
    assert.ok(isLanded(s.task(id)), id);
  }
  assert.equal((await gitOk(s.repo, ["rev-parse", "main"])).stdout.trim(), mainBefore, "main не тронут");
  // родитель сам ушёл в проверку: done, идут линзы, не влит
  const p = s.task(P);
  assert.equal(p.status, "done");
  assert.equal(p.lenses_pending, true);
  assert.equal(p.merged, undefined);
  assert.equal((await s.queue.mergeOne(s.pid, P)).result, "skipped");
});

test("линзы и слияние один раз: на подзадачах линз нет, после последней — линзы родителя на общий дифф и одно слияние в main", async (t) => {
  const s = await setup(t, { chain_mode: true, auto_merge: true });
  s.epic({ [P]: { check: `test -f ${A}.txt && test -f ${B}.txt && test -f ${C}.txt` }, [A]: { complexity: "hard", strict_security: true } });
  const eng = lensEngine(() => []);
  const lenses = createLensRunner({ db: s.db, board: s.board, bus: s.bus, engines: { fake: eng.adapter } });
  for (const id of [A, C, B]) {
    await s.work(id);
    assert.equal(s.task(id).lenses_pending, undefined, id);
    if (id !== B) assert.equal((await s.queue.mergeOne(s.pid, id)).result, "merged");
  }
  assert.equal(eng.jobs.length, 0, "у подзадач линзы не запускались");
  // исполнитель последней подзадачи: onDone вливает её, затем сам ведёт линзы родителя и его слияние
  const merges: string[] = [];
  const ctx = {
    db: s.db, pid: s.pid, signal: new AbortController().signal,
    opts: {
      lenses,
      onDone: async (id: string) => {
        merges.push(id);
        await s.queue.mergeOne(s.pid, id, true);
      },
    },
  } as unknown as WorkerCtx;
  await ctx.opts.onDone!(B);
  assert.equal(s.task(P).lenses_pending, true);
  await epicAfterDone(ctx, B, "fake");
  assert.deepEqual(merges, [B, P]);

  // линзы — один раунд, три линзы, на ветке родителя, дифф от main
  assert.deepEqual(eng.jobs.map((j) => j.agent).sort(), ["lens-security"]);
  for (const j of eng.jobs) {
    assert.equal(j.taskId, P);
    assert.match(j.prompt, new RegExp(`git diff main\\.\\.\\.task/${P}`));
  }
  // одно слияние в main: родитель и подзадачи влиты одним коммитом
  const p = s.task(P);
  assert.equal(p.status, "done");
  assert.ok(isMerged(p), p.merged);
  for (const id of [A, B, C]) {
    assert.equal(s.task(id).merged, p.merged, id);
    assert.ok(s.notes(id).some((n) => n === `влита в составе большой задачи ${P}`), id);
    assert.equal(await s.show("main", `${id}.txt`), id + "\n");
  }
  const merges1 = (await gitOk(s.repo, ["log", "--merges", "--first-parent", "--format=%s", "main"])).stdout.trim().split("\n");
  assert.deepEqual(merges1, [`Merge task/${P}: Задача ${P}`]);
  // ветки подзадач и родителя убраны
  for (const id of [P, A, B, C]) {
    assert.equal((await git(s.repo, ["rev-parse", "--verify", "-q", `refs/heads/task/${id}`])).code, 1, id);
  }
  assert.equal(fs.existsSync(taskWorktree(s.repo, P)), false);
});

test("большая задача: на линзах только minor — подзадачи не возвращаются, родитель вливается, minor — в его «Итоге» один раз", async (t) => {
  const s = await setup(t, { chain_mode: true, auto_merge: true });
  s.epic({ [P]: { check: `test -f ${A}.txt && test -f ${B}.txt && test -f ${C}.txt` }, [A]: { complexity: "hard", strict_security: true } });
  const eng = lensEngine((lens) => (lens === "security" ? [{ lens: "security", path: `${A}.txt`, line: 1, severity: "minor", text: "мелочь принята" }] : []));
  const lenses = createLensRunner({ db: s.db, board: s.board, bus: s.bus, engines: { fake: eng.adapter } });
  for (const id of [A, C, B]) {
    await s.work(id);
    assert.equal(s.task(id).lenses_pending, undefined, id);
    if (id !== B) assert.equal((await s.queue.mergeOne(s.pid, id)).result, "merged");
  }
  assert.equal(eng.jobs.length, 0, "у подзадач линзы не запускались");
  // исполнитель последней подзадачи: onDone вливает её, затем сам ведёт линзы родителя и его слияние
  const merges: string[] = [];
  const ctx = {
    db: s.db, pid: s.pid, signal: new AbortController().signal,
    opts: {
      lenses,
      onDone: async (id: string) => {
        merges.push(id);
        await s.queue.mergeOne(s.pid, id, true);
      },
    },
  } as unknown as WorkerCtx;
  await ctx.opts.onDone!(B);
  assert.equal(s.task(P).lenses_pending, true);
  await epicAfterDone(ctx, B, "fake");
  assert.deepEqual(merges, [B, P]);

  const p = s.task(P);
  assert.equal(p.status, "done");
  assert.ok(isMerged(p), p.merged);
  for (const id of [A, B, C]) {
    assert.equal(s.task(id).status, "done", `${id} не возвращена`);
    assert.equal(s.task(id).merged, p.merged, id);
  }
  assert.equal(await s.show("main", `${A}.txt`), A + "\n");
  const body = getTaskDetail(s.db, s.pid, P)!.body;
  assert.equal(body.split("### Замечания линз, принятые без возврата").length, 2, body);
  assert.ok(body.includes(`- ${A}.txt:1 — [security, minor] мелочь принята`), body);
});

test("замечание линзы возвращается подзадаче по scope; после исправления родитель проверяется снова и вливается", async (t) => {
  const s = await setup(t);
  s.epic({ [B]: { complexity: "hard", strict_security: true, scope: ["app/b/**"] }, [C]: { scope: ["app/c/**"] } });
  // первый раунд: security находит ошибку в файле C (по scope — C) и мелочь в файле вне всех scope (уходит последней
  // влитой: время у всех одно, при равенстве — по ID, это C)
  const eng = lensEngine((lens, round) =>
    lens === "security" && round === 1
      ? [
          { lens: "security", path: "app/c/x.ts", line: 1, severity: "major", text: "нет проверки на пустую строку" },
          { lens: "security", path: "loose.txt", line: 1, severity: "minor", text: "опечатка" },
        ]
      : [],
  );
  const lenses = createLensRunner({ db: s.db, board: s.board, bus: s.bus, engines: { fake: eng.adapter } });
  const runLenses = () => lenses.run(s.pid, P, { engine: "fake", signal: new AbortController().signal });
  await s.work(A);
  assert.equal((await s.queue.mergeOne(s.pid, A)).result, "merged");
  await s.work(C, "app/c/x.ts", "export const x = 1;\n");
  assert.equal((await s.queue.mergeOne(s.pid, C)).result, "merged");
  await s.work(B, "loose.txt", "без scope\n");
  assert.equal((await s.queue.mergeOne(s.pid, B)).result, "merged");
  assert.equal(s.task(P).lenses_pending, true);

  const r1 = await runLenses();
  assert.equal(r1.findings.length, 2);
  // C снята с ветки родителя и возвращена с замечанием; A и B остались в ветке; родитель ждёт C
  const c = s.task(C);
  assert.equal(c.status, "new");
  assert.equal(c.merged, undefined);
  assert.equal(c.returns, 1);
  assert.match(getTaskDetail(s.db, s.pid, C)!.body, /нет проверки на пустую строку/);
  assert.ok(isLanded(s.task(A)) && isLanded(s.task(B)));
  const p1 = s.task(P);
  assert.equal(p1.status, "new");
  assert.equal(p1.lenses_pending, undefined);
  assert.ok(s.notes(P).some((n) => n.startsWith("линзы большой задачи: замечания строже minor (1) розданы подзадачам — SPR-1-X-C (2)")));
  assert.ok(s.notes(C).some((n) => n.startsWith("ВОЗВРАЩЕНА С ПРОВЕРКИ") && n.includes("опечатка")));
  assert.equal(s.task(B).status, "done");
  assert.match(takeBlocker(p1, s.all()) ?? "", /большая задача/);
  assert.equal((await s.queue.mergeOne(s.pid, P)).result, "skipped");

  // исправление C — от ветки родителя: в копии уже A и B; файлы сестёр и родителя scope не держат
  assert.equal(scopeConflict(s.task(C), s.all()), null);
  const fix = await s.take(C);
  assert.equal(fix.base, `task/${P}`);
  assert.equal(fs.readFileSync(path.join(fix.wt, "loose.txt"), "utf8"), "без scope\n");
  await s.commit(fix.wt, "app/c/x.ts", "if (x === '') throw new Error();\n");
  await s.close(C);
  const rc = await s.queue.mergeOne(s.pid, C);
  assert.match(rc.message, /идут линзы большой задачи/);
  assert.equal(s.task(P).status, "done");

  // второй раунд чистый — родитель вливается одним слиянием, C с исправлением в main
  assert.deepEqual((await runLenses()).findings, []);
  assert.equal(eng.jobs.length, 2);
  const m = await s.queue.mergeAll(s.pid);
  assert.deepEqual(m.map((x) => [x.id, x.result]), [[P, "merged"]]);
  for (const id of [A, B, C]) assert.ok(isMerged(s.task(id)), id);
  assert.equal(await s.show("main", "app/c/x.ts"), "export const x = 1;\nif (x === '') throw new Error();\n");
});

test("слияние родителя в main не прошло — исправлять возвращается последняя подзадача, ветка родителя цела", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk(P, { check: "exit 1" });
  s.mk(A, { parent_id: P });
  s.mk(C, { parent_id: P });
  await s.work(A);
  await s.queue.mergeOne(s.pid, A);
  await s.work(C);
  // без линз: последняя подзадача сразу ведёт к слиянию родителя, полная проверка падает
  const r = await s.queue.mergeOne(s.pid, C);
  assert.equal(r.result, "merged");
  assert.match(r.message, /большая задача SPR-1-X-EPIC: после слияния с основной веткой проверка не проходит/);
  assert.equal(s.task(P).status, "new");
  assert.equal(s.task(P).merged, undefined);
  assert.equal(s.task(C).status, "new");
  assert.equal(s.task(C).merged, undefined);
  assert.ok(isLanded(s.task(A)));
  assert.ok(s.notes(P).includes(`исправлять возвращена подзадача ${C}: ветка task/${P} цела`));
  assert.equal(await s.show(`task/${P}`, `${C}.txt`), `${C}\n`);
  assert.equal(await s.show("main", `${A}.txt`), null);
});

test("зависимость от подзадачи другой большой задачи ждёт влития того родителя в main", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk(P);
  s.mk(A, { parent_id: P });
  s.mk(B, { parent_id: P });
  s.mk("SPR-1-Y-EPIC");
  s.mk("SPR-1-Y-D", { parent_id: "SPR-1-Y-EPIC", depends_on: [A] });
  s.mk("SPR-1-Y-SOLO", { depends_on: [A] });
  await s.work(A);
  await s.queue.mergeOne(s.pid, A);
  assert.ok(isLanded(s.task(A)));
  // A только в ветке своего родителя: чужая подзадача и задача без родителя её ждут, от её ветки не стартуют
  assert.match(takeBlocker(s.task("SPR-1-Y-D"), s.all()) ?? "", /ждёт слияния SPR-1-X-A/);
  assert.match(takeBlocker(s.task("SPR-1-Y-SOLO"), s.all()) ?? "", /ждёт слияния SPR-1-X-A/);
  assert.equal(depsState(s.task("SPR-1-Y-SOLO"), s.all()).chain, undefined);
  // влитая только в ветку родителя A держит свои файлы для задач вне большой задачи
  s.mk("SPR-1-Z-OTHER", { scope: [`${A}.txt`] });
  assert.equal(scopeConflict(s.task("SPR-1-Z-OTHER"), s.all()), A);
  await s.work(B);
  assert.equal((await s.queue.mergeOne(s.pid, B)).result, "merged");
  assert.ok(isMerged(s.task(P)));
  assert.equal(takeBlocker(s.task("SPR-1-Y-SOLO"), s.all()), null);
  assert.equal(takeBlocker(s.task("SPR-1-Y-D"), s.all()), null);
  assert.equal(await chainStartBranch(s.db, getProject(s.db, s.pid)!, "SPR-1-Y-D"), "task/SPR-1-Y-EPIC");
});

test("без chain_mode: подзадачи от main и со своими слияниями, родитель не берётся, пока подзадачи не влиты", async (t) => {
  const s = await setup(t, {});
  s.mk(P);
  s.mk(A, { parent_id: P, complexity: "hard", strict_security: true });
  s.mk(C, { parent_id: P });
  assert.match(takeBlocker(s.task(P), s.all()) ?? "", /родитель: ждёт подзадачи SPR-1-X-A SPR-1-X-C/);
  assert.equal(pickNext(s.all())?.id, A);
  assert.equal(chainMiddle(s.task(A), s.all()), false);
  const a = await s.take(A);
  assert.equal(a.base, "main");
  await s.commit(a.wt, `${A}.txt`, "a\n");
  await s.close(A);
  // своя сложная подзадача — свои линзы, как раньше
  assert.equal(s.task(A).lenses_pending, true);
  await s.work(C);
  const r = await s.queue.mergeOne(s.pid, C);
  assert.equal(r.result, "merged");
  assert.match(r.message, /влита в main/);
  assert.equal(await s.show("main", `${C}.txt`), `${C}\n`);
  assert.ok(isMerged(s.task(C)));
  // родителя по-прежнему можно взять вручную (владельцем), а исполнителем — когда подзадачи влиты
  assert.match(parentBlocker(s.task(P), s.all()) ?? "", /ждёт подзадачи SPR-1-X-A$/);
});

test("владелец вернул влитую в ветку родителя подзадачу: метка влития снимается при взятии, родитель её ждёт", async (t) => {
  const s = await setup(t, { chain_mode: true, review_lenses: [] });
  s.mk(P);
  s.mk(A, { parent_id: P });
  s.mk(C, { parent_id: P });
  await s.work(A);
  await s.queue.mergeOne(s.pid, A);
  assert.ok(isLanded(s.task(A)));
  s.board.returnByOwner(s.pid, A, { text: "переделать", comments: [] });
  assert.equal(isLanded(s.task(A)), false);
  const a = await s.take(A);
  assert.equal(s.task(A).merged, undefined);
  assert.equal(a.base, `task/${P}`);
  assert.equal(fs.readFileSync(path.join(a.wt, `${A}.txt`), "utf8"), `${A}\n`);
  await s.work(C);
  const rc = await s.queue.mergeOne(s.pid, C);
  assert.equal(rc.result, "merged");
  // A ещё в работе — родитель не проверяется и не вливается
  assert.equal(s.task(P).status, "new");
  assert.match((await s.queue.mergeAll(s.pid)).map((r) => r.message).join("\n"), /^$/);
  await s.commit(a.wt, `${A}.txt`, "fix\n");
  await s.close(A);
  const ra = await s.queue.mergeOne(s.pid, A);
  assert.match(ra.message, /большая задача SPR-1-X-EPIC: влита в main/);
  assert.equal(await s.show("main", `${A}.txt`), `${A}\nfix\n`);
});

test("check_fast падает и на чистой ветке эпика: одна задача-починка, подзадачи не возвращаются, дубля нет", async (t) => {
  const s = await setup(t, { chain_mode: true, check_fast: "test ! -f poison.txt || { echo POISON-FOUND; exit 1; }" });
  // основная ветка уже красная: ветка эпика (от неё) красная и без подзадач
  fs.writeFileSync(path.join(s.repo, "poison.txt"), "x\n");
  await gitOk(s.repo, ["add", "."]);
  await gitOk(s.repo, ["commit", "-q", "-m", "poison"]);
  s.epic();
  await s.work(A);
  await s.work(C);

  const ra = await s.queue.mergeOne(s.pid, A);
  assert.equal(ra.result, "skipped", ra.message);
  assert.match(ra.message, /задача-починка SPR-1-FIX-REPAIR_EPIC/);
  assert.equal(s.task(A).status, "done", "подзадача не возвращена");
  assert.equal(isLanded(s.task(A)), false);
  const repairs = () => s.all().filter((x) => x.id.includes("-REPAIR_"));
  assert.equal(repairs().length, 1);
  const rep = repairs()[0]!;
  assert.equal(rep.parent_id, P);
  assert.match(getTaskDetail(s.db, s.pid, rep.id)?.body ?? "", /POISON-FOUND/);
  assert.ok(!s.notes(A).some((n) => n.includes("СЛИЯНИЕ НЕ ПРОШЛО")));

  const rc = await s.queue.mergeOne(s.pid, C);
  assert.equal(rc.result, "skipped", rc.message);
  assert.match(rc.message, /уже есть/);
  assert.equal(s.task(C).status, "done");
  assert.equal(repairs().length, 1, "второе падение не плодит дубль");
  // временная копия чистой ветки убрана
  assert.equal(fs.existsSync(path.join(path.dirname(s.repo), path.basename(s.repo) + "-wt", ".clean")), false);
});

test("check_fast падает из-за подзадачи, чистая ветка эпика проходит: возврат подзадаче, починки нет", async (t) => {
  const s = await setup(t, { chain_mode: true, check_fast: "test ! -f bad.txt" });
  s.epic();
  await s.work(A, "bad.txt", "bad\n");
  const r = await s.queue.mergeOne(s.pid, A);
  assert.equal(r.result, "bounced", r.message);
  assert.equal(s.task(A).status, "new");
  assert.equal(s.all().filter((x) => x.id.includes("-REPAIR_")).length, 0);
  assert.ok(s.notes(A).some((n) => n.includes("СЛИЯНИЕ НЕ ПРОШЛО")));
});

const X = "SPR-1-X-OTHER";

test("после слияния в main ветка открытого эпика содержит main", async (t) => {
  const s = await setup(t);
  s.epic();
  await s.work(A);
  assert.equal((await s.queue.mergeOne(s.pid, A)).result, "merged");
  assert.equal(await s.show(`task/${P}`, "other.txt"), null);
  s.mk(X, { scope: ["other.txt"] });
  await s.work(X, "other.txt", "other\n");
  const r = await s.queue.mergeOne(s.pid, X);
  assert.equal(r.result, "merged", r.message);
  assert.equal(await s.show(`task/${P}`, "other.txt"), "other\n");
  assert.equal(await s.show(`task/${P}`, `${A}.txt`), `${A}\n`, "работа подзадачи в ветке эпика сохранена");
  assert.equal((await git(s.repo, ["merge-base", "--is-ancestor", "refs/heads/main", `refs/heads/task/${P}`])).code, 0);
  assert.ok(s.notes(P).some((n) => n.includes("подтянут в ветку")));
  // временная копия убрана
  assert.equal(fs.existsSync(path.join(path.dirname(s.repo), path.basename(s.repo) + "-wt", ".sync")), false);
});

test("конфликт main с веткой эпика: одна задача на разрешение, второй раз не плодится, ветка эпика цела", async (t) => {
  const s = await setup(t);
  s.epic();
  await s.work(A, "base.txt", "from-epic\n");
  assert.equal((await s.queue.mergeOne(s.pid, A)).result, "merged");
  const before = (await gitOk(s.repo, ["rev-parse", `refs/heads/task/${P}`])).stdout.trim();
  s.mk(X, { scope: ["base.txt"] });
  await s.work(X, "base.txt", "from-main\n");
  assert.equal((await s.queue.mergeOne(s.pid, X)).result, "merged");
  const fixes = () => s.all().filter((x) => x.id.includes("-SYNC_"));
  assert.equal(fixes().length, 1);
  const fix = fixes()[0]!;
  assert.equal(fix.id, "SPR-1-FIX-SYNC_EPIC");
  assert.equal(fix.parent_id, P);
  assert.equal(fix.status, "new");
  assert.equal((await gitOk(s.repo, ["rev-parse", `refs/heads/task/${P}`])).stdout.trim(), before);
  // ещё одно слияние в main — конфликт тот же, дубля нет
  const Y = "SPR-1-X-THIRD";
  s.mk(Y, { scope: ["third.txt"] });
  await s.work(Y, "third.txt", "y\n");
  assert.equal((await s.queue.mergeOne(s.pid, Y)).result, "merged");
  assert.equal(fixes().length, 1);
  assert.ok(s.notes(P).filter((n) => n.includes("задача на разрешение")).length === 1);
  assert.equal(fs.existsSync(path.join(path.dirname(s.repo), path.basename(s.repo) + "-wt", ".sync")), false);
});

/** Запуск git, где первые n вызовов update-ref/merge --ff-only падают с «cannot lock ref». */
function lockyExec(n: number) {
  const calls = { total: 0, failed: 0 };
  const exec = {
    opts: {},
    git: async (cwd: string, args: string[], opts?: Parameters<typeof git>[2]): Promise<ExecResult> => {
      const adv = args[0] === "update-ref" || (args[0] === "merge" && args[1] === "--ff-only");
      if (adv) {
        calls.total++;
        if (calls.failed < n) {
          calls.failed++;
          return { code: 128, stdout: "", stderr: "fatal: cannot lock ref 'refs/heads/main': Unable to create 'main.lock'", timedOut: false } as ExecResult;
        }
      }
      return git(cwd, args, opts);
    },
  };
  return { exec, calls };
}

async function advanceFixture(t: { after: (fn: () => void) => void }) {
  const s = await setup(t);
  const old = (await gitOk(s.repo, ["rev-parse", "main"])).stdout.trim();
  await gitOk(s.repo, ["checkout", "-q", "-b", "side"]);
  fs.writeFileSync(path.join(s.repo, "n.txt"), "n\n");
  await gitOk(s.repo, ["add", "."]);
  await gitOk(s.repo, ["commit", "-q", "-m", "n"]);
  const sha = (await gitOk(s.repo, ["rev-parse", "HEAD"])).stdout.trim();
  return { s, old, sha };
}

test("cannot lock ref один раз: продвижение удаётся со второй попытки", async (t) => {
  const prev = setAdvancePauseMs(0);
  t.after(() => setAdvancePauseMs(prev));
  const { s, old, sha } = await advanceFixture(t);
  const { exec, calls } = lockyExec(1);
  const r = await advanceMain(s.repo, "main", old, sha, exec);
  assert.equal(r.ok, true, r.detail);
  assert.equal(calls.total, 2);
  assert.equal((await gitOk(s.repo, ["rev-parse", "main"])).stdout.trim(), sha);
});

test("cannot lock ref постоянно: ровно 3 попытки и отказ; другая ошибка — без повтора", async (t) => {
  const prev = setAdvancePauseMs(0);
  t.after(() => setAdvancePauseMs(prev));
  const { s, old, sha } = await advanceFixture(t);
  const { exec, calls } = lockyExec(99);
  const r = await advanceMain(s.repo, "main", old, sha, exec);
  assert.equal(r.ok, false);
  assert.match(r.detail, /cannot lock ref/);
  assert.equal(calls.total, 3);
  // другая ошибка (старое значение не совпало) — одна попытка
  let other = 0;
  const wrong = {
    opts: {},
    git: async (cwd: string, args: string[], opts?: Parameters<typeof git>[2]): Promise<ExecResult> => {
      if (args[0] !== "update-ref") return git(cwd, args, opts);
      other++;
      return { code: 1, stdout: "", stderr: "fatal: disk on fire", timedOut: false } as ExecResult;
    },
  };
  const r2 = await advanceMain(s.repo, "main", old, sha, wrong);
  assert.equal(r2.ok, false);
  assert.match(r2.detail, /disk on fire/);
  assert.equal(other, 1);
});

test("слияние в main при постоянном «cannot lock ref» — ff_failed: задача остаётся в done, ветка цела", async (t) => {
  const prev = setAdvancePauseMs(0);
  t.after(() => setAdvancePauseMs(prev));
  const s = await setup(t);
  await gitOk(s.repo, ["checkout", "-q", "-b", "other"]);
  s.mk(X, { scope: ["other.txt"] });
  await s.work(X, "other.txt", "o\n");
  // зависший замок ссылки main: update-ref падает с «cannot lock ref»
  fs.writeFileSync(path.join(s.repo, ".git", "refs", "heads", "main.lock"), "");
  const r = await s.queue.mergeOne(s.pid, X);
  assert.equal(r.result, "skipped", r.message);
  assert.match(r.message, /продвинуть не удалось/);
  assert.equal(s.task(X).status, "done");
  assert.equal(isMerged(s.task(X)), false);
});
