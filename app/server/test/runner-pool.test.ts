import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, extra: { review?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pool-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt", review: extra.review ?? false }),
    "2026-11-25 10:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  const fake = createFakeAdapter({ delayMs: 10 });
  const pool = createPool({ db, board, bus, mergeQueue, engines: { fake, claude: fake }, pollMs: 20 });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  return { db, pid, board, pool, mk, repo };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("имена исполнителей как в cmd_run", async (t) => {
  const s = await setup(t);
  assert.deepEqual((await s.pool.start(s.pid, { count: 2 })).started, ["dev-1", "dev-2"]);
  await s.pool.stopAll();
  assert.deepEqual((await s.pool.start(s.pid, { count: 1, area: "UI", engine: "fake" })).started, ["ui-fake-1"]);
  assert.deepEqual((await s.pool.start(s.pid, { count: 1, engine: "fake" })).started, ["fake-1"]);
  assert.deepEqual((await s.pool.start(s.pid, { count: 1, area: "ui" })).started, ["ui-1"]);
});

test("предупреждение: проверка включена, исполнитель один", async (t) => {
  const s = await setup(t, { review: true });
  const r = await s.pool.start(s.pid, { count: 1 });
  assert.ok(r.warning?.startsWith("Внимание: проверка включена, а исполнитель один"), r.warning);
  const s2 = await setup(t);
  assert.equal((await s2.pool.start(s2.pid, { count: 1 })).warning, undefined);
});

test("stop во время SLOW: задача в new, живых нет, запусков нет", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-SLOW");
  await s.pool.start(s.pid, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-SLOW")!.status, "work");
  assert.equal(s.pool.list(s.pid)[0]!.task_id, "SPR-1-A-SLOW");
  assert.deepEqual(await s.pool.stop(s.pid), ["dev-1"]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-SLOW")!.status, "new");
  const list = s.pool.list(s.pid);
  assert.equal(list.filter((r) => r.alive).length, 0);
  assert.equal(list[0]!.reason, "остановлен");
  assert.equal(runningRuns(s.db, s.pid).length, 0);
  assert.ok(s.pool.log(s.pid, "dev-1").some((l) => /^\[\d{4}-\d\d-\d\d \d\d:\d\d\] dev-1 → SPR-1-A-SLOW$/.test(l)));
});

test("reap: чужая задача возвращается только по давности", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.board.take(s.pid, "SPR-1-A-ONE", "human-1");
  assert.deepEqual(s.pool.reap(s.pid), []);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "work");
  assert.deepEqual(s.pool.reap(s.pid, 0), ["SPR-1-A-ONE"]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
});

test("auto_merge вливает закрытую задачу", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await s.pool.start(s.pid, { count: 1, auto_merge: true });
  await until(() => !!getTask(s.db, s.pid, "SPR-1-A-ONE")!.merged);
  await until(() => s.pool.list(s.pid).every((r) => !r.alive));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  assert.equal(s.pool.list(s.pid)[0]!.reason, "задач больше нет, выхожу");
});
