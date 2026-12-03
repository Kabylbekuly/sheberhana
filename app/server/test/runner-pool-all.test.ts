import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, RunnerSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listRunnerExits } from "../src/db/runner-exits.ts";
import { runningRuns } from "../src/db/runs.ts";
import { getTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";

async function mkRepo(root: string, name: string): Promise<string> {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pool-all-")));
  const db = openDb(":memory:");
  const mkProject = async (name: string) =>
    insertProject(
      db,
      CreateProjectSchema.parse({ name, path: await mkRepo(root, name), check: "! grep -q bad shared.txt", review: false }),
      "2026-11-25 10:00",
    ).id;
  const pid = await mkProject("demo");
  const pid2 = await mkProject("other");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  const fake = createFakeAdapter({ delayMs: 10 });
  const pool = createPool({ db, board, bus, mergeQueue, engines: { fake, claude: fake }, pollMs: 20 });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mk = (id: string, p: number) => board.create(p, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  return { db, pid, pid2, pool, mk };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("listAll видит живых обоих проектов с since; stopEverything останавливает и пишет stopped", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-SLOW", s.pid);
  s.mk("SPR-1-B-SLOW", s.pid2);
  await s.pool.start(s.pid, { count: 1 });
  await s.pool.start(s.pid2, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 1 && runningRuns(s.db, s.pid2).length === 1);

  const all = s.pool.listAll();
  assert.equal(all.length, 2);
  for (const r of all) {
    RunnerSchema.parse(r);
    assert.match(r.since ?? "", /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.equal(r.alive, true);
  }
  assert.deepEqual(all.map((r) => r.project_id), [s.pid, s.pid2]);
  assert.equal(s.pool.list(s.pid)[0]!.since, all[0]!.since);

  const stopped = await s.pool.stopEverything();
  assert.deepEqual(
    stopped.map((x) => x.project_id).sort(),
    [s.pid, s.pid2].sort(),
  );
  assert.equal(s.pool.listAll().length, 0);
  assert.ok(s.pool.list(s.pid).every((r) => !r.alive));
  assert.ok(s.pool.list(s.pid2).every((r) => !r.alive));

  const exits = listRunnerExits(s.db);
  assert.equal(exits.length, 2);
  assert.ok(exits.every((e) => e.kind === "stopped"));
  assert.deepEqual(await s.pool.stopEverything(), []);
});

test("исполнитель, упёршийся в потолок, пишет kind = budget", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE", s.pid);
  await s.pool.start(s.pid, { count: 1, budget_usd: 0.1 });
  await until(() => getTask(s.db, s.pid, "SPR-1-A-ONE")!.status === "done");
  await until(() => s.pool.list(s.pid).every((r) => !r.alive));
  const exits = listRunnerExits(s.db, { projectId: s.pid });
  assert.equal(exits.length, 1);
  assert.equal(exits[0]!.kind, "budget");
  assert.match(exits[0]!.reason, /^потолок расхода:/);
});
