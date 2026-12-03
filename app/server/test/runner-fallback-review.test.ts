import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, type EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents, updateTask } from "../src/db/tasks.ts";
import { setFallback } from "../src/db/fallback.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";

const ID = "SPR-52-SERVER-REVIEW";

async function setup(t: { after(fn: () => void): void }) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-review-limit-")));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "test@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  await gitOk(repo, ["commit", "--allow-empty", "-qm", "init"]);
  await gitOk(repo, ["branch", `task/${ID}`]);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "test", path: repo, check: "true" }), "2026-12-02 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: ID, scope: ["src/"] }));
  updateTask(db, pid, ID, { status: "review", owner: "author", engine: "codex" });
  const runs: string[] = [];
  const adapter = (name: string, capped: boolean, paid = false): EngineAdapter => ({
    name, paid,
    async *run(job): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        assert.equal(job.role, "reviewer");
        runs.push(name);
        if (capped) {
          yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
          return;
        }
        board.approve(pid, ID, "reviewer");
      }
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  });
  const run = (engines: Record<string, EngineAdapter>) => runWorker({
    db, board, bus, projectId: pid, name: "reviewer", engine: "codex", engines,
    review: true, budget: {}, runStart: "2000-01-01 00:00:00", pollMs: 10,
    signal: new AbortController().signal, peers: () => [], setIdle: () => {}, log: () => {},
  });
  return { db, pid, adapter, run, runs, task: () => getTask(db, pid, ID)!, texts: () => listEvents(db, pid, ID).map(e => e.text) };
}

for (const next of ["claude", "claude-api"]) {
  test(`ревью на лимите переходит на явное звено ${next}`, async t => {
    const s = await setup(t);
    setFallback(s.db, { links: [{ engine: "codex" }, { engine: next }], retries: 2 });
    await s.run({ codex: s.adapter("codex", true), [next]: s.adapter(next, false, next === "claude-api") });
    assert.deepEqual(s.runs, ["codex", next]);
    assert.equal(s.task().status, "done");
    assert.equal(s.task().owner, "author");
    assert.ok(s.texts().some(x => x.startsWith(`повтор на ${next} (запасная цепочка: звено 2 из 2, попытка 1 из 2): лимит движка codex`)));
  });
}

test("без цепочки ревью освобождается и останавливается, платный движок не запускается", async t => {
  const s = await setup(t);
  const result = await s.run({ codex: s.adapter("codex", true), "claude-api": s.adapter("claude-api", false, true) });
  assert.deepEqual(s.runs, ["codex"]);
  assert.equal(s.task().status, "review");
  assert.ok(!s.task().reviewer);
  assert.match(result.reason, /лимит движка:.*Проверка .* освобождена/);
  assert.ok(!s.texts().some(x => x.startsWith("повтор на ")));
});

test("исчерпанная цепочка освобождает ревью и пишет причину", async t => {
  const s = await setup(t);
  setFallback(s.db, { links: [{ engine: "codex" }], retries: 2 });
  const result = await s.run({ codex: s.adapter("codex", true) });
  assert.deepEqual(s.runs, ["codex"]);
  assert.equal(s.task().status, "review");
  assert.ok(!s.task().reviewer);
  assert.match(result.reason, /лимит движка:/);
  assert.ok(s.texts().some(x => x.includes("запасная цепочка исчерпана")));
});
