import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { setFallback } from "../src/db/fallback.ts";
import { nowSecond } from "../src/core/time.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

// Вид 7 (SPR-72-SERVER-HOLD_ROUTER): лимит и потолок расхода не ставят задачи на паузу — лимит без годного
// звена оставляет задачу в new (исполнитель берёт другие), потолок расхода останавливает исполнителя.

const A = "SPR-1-A-ONE";
const B = "SPR-1-B-TWO";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-limit-no-hold-")));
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
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-09 10:00");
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
  const texts = (id: string) => listEvents(db, pid, id).map((e) => e.text);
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
  return { db, pid, board, mk, lines, opts, texts, limit };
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

const fake = () => createFakeAdapter({ delayMs: 10 });

test("лимит движка без годного звена: задачи остаются new (не hold), исполнитель берёт другие", async (t) => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "codex" }, { engine: "claude" }], retries: 1 });
  s.mk(A, "codex");
  s.mk(B);
  s.limit("claude");
  const r = await runWorker(s.opts({ codex: codexCap(), claude: fake() }));
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
  for (const id of [A, B]) {
    const task = getTask(s.db, s.pid, id)!;
    assert.equal(task.status, "new", `${id} не должна быть на паузе`);
    assert.ok(!s.texts(id).some((x) => x.startsWith("HOLD:")), `${id}: паузы нет`);
  }
  assert.equal(getTask(s.db, s.pid, A)!.engine, "codex");
  assert.ok(s.lines.some((l) => l.includes("беру другие задачи")), s.lines.join("\n"));
});

test("потолок расхода: исполнитель остановлен, задачи не на паузе", async (t) => {
  const s = await setup(t);
  s.mk(A);
  s.mk(B);
  // расход проекта с начала запуска уже выше потолка
  const run = insertRun(s.db, { project_id: s.pid, task_id: A, agent: "w0", role: "worker", engine: "codex", started: "2026-12-09 11:00:00" });
  insertUsage(s.db, { run_id: run.id, status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 1.25, model: "m" });
  const r = await runWorker(s.opts({ codex: codexCap(), claude: fake() }, { budget: { usd: 0.5 } }));
  assert.match(r.reason, /^потолок расхода: потрачено \$1\.25 из \$0\.50/);
  assert.ok(r.reason.includes("Новых задач не беру"), r.reason);
  for (const id of [A, B]) {
    const task = getTask(s.db, s.pid, id)!;
    assert.equal(task.status, "new", `${id} не должна быть на паузе`);
    assert.ok(!s.texts(id).some((x) => x.startsWith("HOLD:")), `${id}: паузы нет`);
  }
});
