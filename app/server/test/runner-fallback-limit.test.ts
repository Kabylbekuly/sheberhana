import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents, updateTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { getLimitHit, setLimitHit } from "../src/db/quota.ts";
import { setFallback, setProjectFallback } from "../src/db/fallback.ts";
import { nowSecond } from "../src/core/time.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import { createCtx } from "../src/runner/worker-context.ts";
import { chainOrigin, fallbackConfigured, moveAlongFallback, moveOnLimit } from "../src/runner/fallback.ts";

// Лимит движка: задача сразу уходит на следующее годное звено запасной цепочки; годного нет — ждёт, как раньше.

const A = "SPR-1-A-ONE";
const B = "SPR-1-B-TWO";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-flimit-")));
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
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-02 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  const mk = (id: string, engine?: string) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], ...(engine ? { engine } : {}) }));
  const lines: string[] = [];
  const opts = (engines: Record<string, EngineAdapter>, extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "codex",
    engines,
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  const texts = (id = A) => listEvents(db, pid, id).map((e) => e.text);
  const notes = (id = A) => texts(id).filter((x) => x.startsWith("повтор на "));
  const runsOn = (engine: string) => listRuns(db, { projectId: pid }).filter((r) => r.engine === engine && r.task_id === A).length;
  const limit = (engine: string) =>
    setLimitHit(db, {
      engine,
      text: "лимит",
      time: nowSecond(),
      until: nowSecond(new Date(Date.now() + 3600_000)),
      until_known: true,
      project_id: pid,
      task_id: A,
      run_id: 0,
      agent: "w0",
    });
  return { db, pid, board, mk, lines, opts, texts, notes, runsOn, limit };
}

const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };

/** codex упирается в spend cap на любой задаче; ping отвечает. */
function codexCap(): EngineAdapter {
  return {
    name: "codex",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
    },
  };
}

/** Движок, который не стартует (код 3); ping отвечает. */
function broken(name: string): EngineAdapter {
  return {
    name,
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        yield { type: "end", exit_code: 3, error: "упал" };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

const fake = () => createFakeAdapter({ delayMs: 10 });

test("spend cap у codex по итогам запуска: задача сразу в new на claude с заметкой, исполнитель берёт и её, и следующую", async (t) => {
  const s = await setup(t);
  s.mk(A);
  s.mk(B);
  const r = await runWorker(s.opts({ codex: codexCap(), claude: fake() }));
  assert.equal(r.reason, "задач больше нет, выхожу");
  assert.ok(getLimitHit(s.db, "codex"));
  assert.equal(s.runsOn("codex"), 1);
  assert.equal(s.runsOn("claude"), 1);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0]!, /^повтор на claude \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): лимит движка codex исчерпан до \d{4}-\d\d-\d\d \d\d:\d\d/);
  assert.ok(
    s.texts().some((x) => /^возвращена в new: лимит движка codex исчерпан до .+ — повтор на claude$/.test(x)),
    s.texts().join("\n"),
  );
  const a = getTask(s.db, s.pid, A)!;
  assert.equal(a.engine, "claude");
  assert.notEqual(a.status, "new");
  assert.notEqual(getTask(s.db, s.pid, B)!.status, "new");
  assert.ok(!s.lines.some((l) => l.includes("беру другие задачи")), s.lines.join("\n"));
});

test("лимит до запуска: задача уходит на следующее звено без запуска codex", async (t) => {
  const s = await setup(t);
  s.mk(A);
  s.limit("codex");
  await runWorker(s.opts({ codex: codexCap(), claude: fake() }));
  assert.equal(s.runsOn("codex"), 0);
  assert.equal(s.runsOn("claude"), 1);
  assert.match(s.notes()[0]!, /^повтор на claude \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): codex — лимит до \d{4}-\d\d-\d\d \d\d:\d\d, пропущен$/);
  assert.notEqual(getTask(s.db, s.pid, A)!.status, "new");
});

test("все звенья на лимите: задача ждёт, как раньше (deferForLimit), без перехода", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "codex" }, { engine: "claude" }], retries: 1 });
  s.mk(A, "codex");
  s.limit("claude");
  const r = await runWorker(s.opts({ codex: codexCap(), claude: fake() }));
  assert.equal(s.runsOn("codex"), 1);
  assert.equal(s.runsOn("claude"), 0);
  assert.equal(s.notes().length, 0);
  const a = getTask(s.db, s.pid, A)!;
  assert.equal(a.status, "new");
  assert.equal(a.engine, "codex");
  assert.ok(r.reason.startsWith("лимит движка: лимит движка codex исчерпан"), r.reason);
  assert.ok(s.lines.some((l) => l.includes("беру другие задачи")));
});

test("звено того же движка с другой моделью пропускается: лимит — на весь движок", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "codex" }, { engine: "codex", model: "gpt-mini" }, { engine: "claude" }], retries: 1 });
  s.mk(A);
  await runWorker(s.opts({ codex: codexCap(), claude: fake() }));
  assert.match(s.notes()[0]!, /^повтор на claude \(запасная цепочка: звено 3 из 3, попытка 1 из 1\): лимит движка codex/);
  assert.equal(s.runsOn("codex"), 1);
});

test("закреплённая задача при настроенной цепочке уходит по ней; цепочка проекта тоже считается", async (t) => {
  const s = await setup(t);
  setProjectFallback(s.db, s.pid, { links: [{ engine: "codex" }, { engine: "claude" }], retries: null });
  s.mk(A, "codex");
  s.limit("codex");
  await runWorker(s.opts({ codex: codexCap(), claude: fake() }, { engine: "claude" }));
  assert.equal(s.runsOn("codex"), 0);
  assert.equal(s.runsOn("claude"), 1);
  assert.match(s.notes()[0]!, /^повтор на claude \(запасная цепочка: звено 2 из 2, попытка 1 из 1\): codex — лимит до /);
  const a = getTask(s.db, s.pid, A)!;
  assert.equal(a.engine, "claude");
  assert.notEqual(a.status, "new");
});

test("закреплённая задача без настроенной цепочки на лимите не берётся", async (t) => {
  const s = await setup(t);
  s.mk(A, "codex");
  s.limit("codex");
  const r = await runWorker(s.opts({ codex: codexCap(), claude: fake() }, { engine: "claude" }));
  assert.equal(listRuns(s.db, { projectId: s.pid }).filter((x) => x.task_id === A).length, 0);
  assert.equal(s.notes().length, 0);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
});

test("попытка звена при лимите не тратится: на новом звене все retries попыток", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "codex" }, { engine: "b" }], retries: 2 });
  s.mk(A);
  await runWorker(s.opts({ codex: codexCap(), b: broken("b") }));
  const heads = s.notes().map((x) => x.slice(0, x.indexOf("): ") + 1));
  assert.deepEqual(heads, [
    "повтор на b (запасная цепочка: звено 2 из 2, попытка 1 из 2)",
    "повтор на b (запасная цепочка: звено 2 из 2, попытка 2 из 2)",
  ]);
  assert.equal(s.runsOn("b"), 2);
  assert.equal(s.runsOn("codex"), 1);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
});

test("moveOnLimit: задача уже не наша (new, done, review, чужой work) — не трогает задачу и не зовёт deferForLimit", async (t) => {
  const s = await setup(t);
  s.mk(A);
  const ctx = createCtx(s.opts({ codex: codexCap(), claude: fake() }));
  const why = "лимит движка codex исчерпан до 2026-12-02 12:00";

  // new
  assert.equal(await moveOnLimit(ctx, A, { engine: "codex", maxTurns: 10 }, why), false);
  assert.equal(ctx.deferred.size, 0);
  assert.equal(ctx.lastLimit, "");
  assert.equal(s.notes().length, 0);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.equal(getTask(s.db, s.pid, A)!.engine ?? "", "");

  // done
  updateTask(s.db, s.pid, A, { status: "done", owner: "w1" });
  assert.equal(await moveOnLimit(ctx, A, { engine: "codex", maxTurns: 10 }, why), false);
  assert.equal(ctx.deferred.size, 0);
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
  assert.equal(getTask(s.db, s.pid, A)!.engine ?? "", "");

  // review
  updateTask(s.db, s.pid, A, { status: "review", owner: "w1", reviewer: "" });
  assert.equal(await moveOnLimit(ctx, A, { engine: "codex", maxTurns: 10 }, why), false);
  assert.equal(getTask(s.db, s.pid, A)!.status, "review");

  // work у другого исполнителя — чужую задачу нельзя ни переводить, ни отпускать в new
  updateTask(s.db, s.pid, A, { status: "work", owner: "other" });
  assert.equal(await moveOnLimit(ctx, A, { engine: "codex", maxTurns: 10 }, why), false);
  assert.equal(ctx.deferred.size, 0);
  assert.equal(getTask(s.db, s.pid, A)!.status, "work");
  assert.equal(getTask(s.db, s.pid, A)!.owner, "other");
  assert.equal(s.notes().length, 0);

  // review=true, но задача уже одобрена (done) — не пишем заметку «запасная цепочка исчерпана»
  updateTask(s.db, s.pid, A, { status: "done", owner: "other", reviewer: "w1" });
  assert.equal(await moveOnLimit(ctx, A, { engine: "codex", maxTurns: 10 }, why, true), false);
  assert.ok(!s.texts().some((x) => x.includes("повтор проверки невозможен")));
});

test("лимит в конце запуска, задача уже done — статус не меняется, повтора нет, в журнале только расход", async (t) => {
  const s = await setup(t);
  s.mk(A);
  const doneIds: string[] = [];
  const codexDoneThenCap: EngineAdapter = {
    name: "codex",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      await s.board.done(s.pid, A, {
        force: true,
        review: false,
        guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) },
      });
      yield USAGE;
      yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
    },
  };
  await runWorker(s.opts({ codex: codexDoneThenCap, claude: fake() }, { onDone: async (id) => void doneIds.push(id) }));
  assert.ok(getLimitHit(s.db, "codex"));
  const a = getTask(s.db, s.pid, A)!;
  assert.equal(a.status, "done");
  assert.equal(a.engine ?? "", "");
  assert.equal(s.runsOn("codex"), 1);
  assert.equal(s.runsOn("claude"), 0);
  assert.equal(s.notes().length, 0);
  assert.ok(s.texts().some((x) => x.startsWith("расход запуска:")), s.texts().join("\n"));
  assert.ok(!s.texts().some((x) => x.startsWith("возвращена в new:")), s.texts().join("\n"));
  assert.ok(!s.lines.some((l) => l.includes("беру другие задачи")), s.lines.join("\n"));
  assert.deepEqual(doneIds, [A]);
});

test("лимит в конце запуска, задача уже в review — статус не меняется, повтора нет", async (t) => {
  const s = await setup(t);
  s.mk(A);
  const codexReviewThenCap: EngineAdapter = {
    name: "codex",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      await s.board.done(s.pid, A, {
        force: true,
        review: true,
        guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) },
      });
      yield USAGE;
      yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
    },
  };
  await runWorker(s.opts({ codex: codexReviewThenCap, claude: fake() }, { review: true }));
  const a = getTask(s.db, s.pid, A)!;
  assert.equal(a.status, "review");
  assert.equal(a.engine ?? "", "");
  assert.equal(s.runsOn("codex"), 1);
  assert.equal(s.runsOn("claude"), 0);
  assert.equal(s.notes().length, 0);
  assert.ok(s.texts().some((x) => x.startsWith("расход запуска:")), s.texts().join("\n"));
  assert.ok(!s.lines.some((l) => l.includes("беру другие задачи")), s.lines.join("\n"));
});

test("гонка во время moveOnLimit: задача стала done, пока пинговали следующее звено — перехода нет", async (t) => {
  const s = await setup(t);
  s.mk(A);
  const doneIds: string[] = [];
  const claudeRacingPing: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        // во время ping задача успела закрыться (done)
        updateTask(s.db, s.pid, A, { status: "done" });
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  await runWorker(s.opts({ codex: codexCap(), claude: claudeRacingPing }, { onDone: async (id) => void doneIds.push(id) }));
  const a = getTask(s.db, s.pid, A)!;
  assert.equal(a.status, "done");
  assert.equal(a.engine ?? "", "");
  assert.equal(s.runsOn("codex"), 1);
  assert.equal(s.runsOn("claude"), 0);
  assert.equal(s.notes().length, 0);
  assert.ok(!s.texts().some((x) => x.startsWith("возвращена в new:")), s.texts().join("\n"));
  assert.deepEqual(doneIds, [A]);
});

test("гонка во время moveOnLimit при исчерпании цепочки: задача стала done во время ping — deferForLimit не вызывается", async (t) => {
  const s = await setup(t);
  s.mk(A);
  updateTask(s.db, s.pid, A, { status: "work", owner: "w1" });
  const silentRacing: EngineAdapter = {
    name: "claude",
    async *run(): AsyncGenerator<EngineEvent> {
      updateTask(s.db, s.pid, A, { status: "done" });
      yield { type: "end", exit_code: 1, error: "нет входа" };
    },
  };
  const ctx = createCtx(s.opts({ codex: codexCap(), claude: silentRacing }));
  const moved = await moveOnLimit(ctx, A, { engine: "codex", maxTurns: 10 }, "лимит движка codex исчерпан до 2026-12-02 12:00");
  assert.equal(moved, false);
  assert.equal(ctx.deferred.size, 0);
  assert.equal(ctx.lastLimit, "");
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
});

test("moveAlongFallback: не трогает задачу, если она уже done или ушла во время ping (сбой старта и выход)", async (t) => {
  const s = await setup(t);
  s.mk(A);
  let pinged = false;
  const spy: EngineAdapter = {
    name: "claude",
    async *run(): AsyncGenerator<EngineEvent> {
      pinged = true;
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  const ctx = createCtx(s.opts({ codex: broken("codex"), claude: spy }));
  updateTask(s.db, s.pid, A, { status: "done", owner: "w1" });
  const r1 = await moveAlongFallback(ctx, A, { engine: "codex", maxTurns: 10 }, process.cwd(), { kind: "start", text: "упал" });
  assert.equal(r1.moved, false);
  assert.equal(pinged, false);
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
  assert.equal(getTask(s.db, s.pid, A)!.engine ?? "", "");
  assert.equal(s.notes().length, 0);

  // гонка при сбое старта через runWorker: задача закрылась во время ping следующего звена
  const s2 = await setup(t);
  s2.mk(A);
  const doneIds: string[] = [];
  const claudeRaceStart: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        updateTask(s2.db, s2.pid, A, { status: "done" });
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  await runWorker(s2.opts({ codex: broken("codex"), claude: claudeRaceStart }, { onDone: async (id) => void doneIds.push(id) }));
  const a2 = getTask(s2.db, s2.pid, A)!;
  assert.equal(a2.status, "done");
  assert.equal(a2.engine ?? "", "");
  assert.equal(s2.runsOn("claude"), 0);
  assert.equal(s2.notes().length, 0);
  assert.ok(!s2.texts().some((x) => x.includes("повтор невозможен")), s2.texts().join("\n"));
  assert.deepEqual(doneIds, [A]);
  // гонка при выходе без закрытия через runWorker: задача закрылась во время ping следующего звена
  const s3 = await setup(t);
  s3.mk(A);
  const doneIds3: string[] = [];
  const quittingCodex: EngineAdapter = {
    name: "codex",
    async *run(): AsyncGenerator<EngineEvent> {
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  const claudeRaceQuit: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        updateTask(s3.db, s3.pid, A, { status: "done" });
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  await runWorker(s3.opts({ codex: quittingCodex, claude: claudeRaceQuit }, { onDone: async (id) => void doneIds3.push(id) }));
  const a3 = getTask(s3.db, s3.pid, A)!;
  assert.equal(a3.status, "done");
  assert.equal(a3.engine ?? "", "");
  assert.equal(s3.runsOn("claude"), 0);
  assert.equal(s3.notes().length, 0);
  assert.ok(!s3.texts().some((x) => x.includes("повтор невозможен")), s3.texts().join("\n"));
  assert.deepEqual(doneIds3, [A]);
});

test("afterReview: проверяющий одобрил задачу и упёрся в лимит — статус done и onDone без снятия проверки", async (t) => {
  const s = await setup(t);
  s.mk(A);
  const proj = s.db.prepare("SELECT path FROM projects WHERE id = ?").get(s.pid) as { path: string };
  await gitOk(proj.path, ["branch", `task/${A}`]);
  updateTask(s.db, s.pid, A, { status: "review", owner: "author", engine: "codex" });
  const doneIds: string[] = [];
  setFallback(s.db, { links: [{ engine: "codex" }, { engine: "claude" }], retries: 1 });
  const approveThenCap: EngineAdapter = {
    name: "codex",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        s.board.approve(s.pid, A, "w1");
        yield USAGE;
        yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  const r = await runWorker(s.opts({ codex: approveThenCap, claude: fake() }, { review: true, onDone: async (id) => void doneIds.push(id) }));
  assert.equal(getTask(s.db, s.pid, A)!.status, "done");
  assert.equal(s.runsOn("claude"), 0);
  assert.ok(!s.texts().some((x) => x.includes("повтор проверки невозможен")));
  assert.ok(!r.reason.includes("Проверка"), r.reason);
  assert.deepEqual(doneIds, [A]);

  // гонка во время moveOnLimit у проверяющего: задача одобрена, пока пинговали следующее звено
  const s2 = await setup(t);
  s2.mk(A);
  const proj2 = s2.db.prepare("SELECT path FROM projects WHERE id = ?").get(s2.pid) as { path: string };
  await gitOk(proj2.path, ["branch", `task/${A}`]);
  updateTask(s2.db, s2.pid, A, { status: "review", owner: "author", engine: "codex" });
  const doneIds2: string[] = [];
  setFallback(s2.db, { links: [{ engine: "codex" }, { engine: "claude" }], retries: 1 });
  const claudeRaceReview: EngineAdapter = {
    name: "claude",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId === null) {
        s2.board.approve(s2.pid, A, "w1");
        yield USAGE;
        yield { type: "end", exit_code: 0 };
        return;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  const r2 = await runWorker(s2.opts({ codex: codexCap(), claude: claudeRaceReview }, { review: true, onDone: async (id) => void doneIds2.push(id) }));
  assert.equal(getTask(s2.db, s2.pid, A)!.status, "done");
  assert.equal(s2.runsOn("claude"), 0);
  assert.ok(!s2.texts().some((x) => x.includes("повтор проверки невозможен")));
  assert.ok(!r2.reason.includes("Проверка"), r2.reason);
  assert.deepEqual(doneIds2, [A]);
});

test("fallbackConfigured: пусто по умолчанию; общая или проекта — настроена; проект может обнулить общую", async (t) => {
  const s = await setup(t);
  assert.equal(fallbackConfigured(s.db, s.pid), false);
  setFallback(s.db, { links: [{ engine: "claude" }], retries: 1 });
  assert.equal(fallbackConfigured(s.db, s.pid), true);
  setProjectFallback(s.db, s.pid, { links: [], retries: null });
  assert.equal(fallbackConfigured(s.db, s.pid), false);
});

test("chainOrigin: цепочка, начатая лимитом, начинается с движка лимита", () => {
  const n = (reason: string) => `повтор на claude (запасная цепочка: звено 2 из 2, попытка 1 из 1): ${reason}`;
  assert.equal(chainOrigin([n("лимит движка codex исчерпан до 2026-12-02 12:00")], "claude"), "codex");
  assert.equal(chainOrigin([n("codex — лимит до 2026-12-02 12:00, пропущен")], "claude"), "codex");
  assert.equal(chainOrigin([n("движок agy не запустился (код 3)")], "claude"), "agy");
  assert.equal(chainOrigin([], "claude"), "claude");
});
