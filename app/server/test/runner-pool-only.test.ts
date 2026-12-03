import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Agent, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { listRunnerExits } from "../src/db/runner-exits.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { ONLY_DONE_REASON, runWorker } from "../src/runner/worker.ts";

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, extra: { review?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pool-only-")));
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
  return { db, pid, board, bus, pool, mk, repo };
}

const takes = (s: Awaited<ReturnType<typeof setup>>, id: string) =>
  getTaskDetail(s.db, s.pid, id)!.events.filter((e) => e.text === "взял в работу").length;

test("only: берёт только разрешённые задачи и выходит, неразрешённые остаются new", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-A-TWO");
  s.mk("SPR-1-A-SKIP");
  const allowed = new Set(["SPR-1-A-ONE", "SPR-1-A-TWO"]);
  const r = s.pool.startOnly(s.pid, { only: (task: Task) => allowed.has(task.id) });
  assert.equal(r.name, "day-1");
  assert.ok(s.pool.listAll().some((x) => x.name === "day-1" && x.alive), "живой виден в listAll");
  assert.equal(await r.finished, ONLY_DONE_REASON);
  assert.equal(ONLY_DONE_REASON, "отмеченные задачи кончились, выхожу");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")!.status, "done");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-SKIP")!.status, "new");
  const mine = s.pool.list(s.pid).find((x) => x.name === "day-1")!;
  assert.equal(mine.alive, false);
  assert.equal(mine.reason, ONLY_DONE_REASON);
  const exits = listRunnerExits(s.db, { projectId: s.pid });
  assert.equal(exits.length, 1);
  assert.equal(exits[0]!.name, "day-1");
  assert.equal(exits[0]!.kind, "finished");
  assert.equal(exits[0]!.reason, ONLY_DONE_REASON);
});

test("only: пустой набор — сразу выход без ожидания", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = s.pool.startOnly(s.pid, { only: () => false });
  assert.equal(await r.finished, ONLY_DONE_REASON);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
});

test("only + проверка: разрешённую задачу проверяет исполнитель не из avoidNames", async (t) => {
  const s = await setup(t, { review: true });
  s.mk("SPR-1-A-ONE");
  const only = (task: Task) => task.id === "SPR-1-A-ONE";
  // day-1 делает задачу, свою не проверяет — выходит, задача ждёт на проверке
  const first = s.pool.startOnly(s.pid, { only });
  assert.equal(first.name, "day-1");
  assert.equal(await first.finished, ONLY_DONE_REASON);
  let cur = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(cur.status, "review");
  assert.equal(cur.owner, "day-1");
  // без avoidNames имя мёртвого day-1 переиспользуется — и проверить нельзя
  const again = s.pool.startOnly(s.pid, { only });
  assert.equal(again.name, "day-1");
  assert.equal(await again.finished, ONLY_DONE_REASON);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");
  // с avoidNames — другое имя, проверка проходит
  const reviewer = s.pool.startOnly(s.pid, { only, avoidNames: ["day-1"] });
  assert.equal(reviewer.name, "day-2");
  assert.equal(await reviewer.finished, ONLY_DONE_REASON);
  cur = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(cur.status, "done");
  assert.equal(cur.reviewer, "day-2");
});

test("only + проверка: неразрешённую задачу на проверке не берёт", async (t) => {
  const s = await setup(t, { review: true });
  s.mk("SPR-1-A-ONE");
  const first = s.pool.startOnly(s.pid, { only: () => true });
  await first.finished;
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");
  const other = s.pool.startOnly(s.pid, { only: () => false, avoidNames: ["day-1"] });
  assert.equal(await other.finished, ONLY_DONE_REASON);
  const cur = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(cur.status, "review");
  assert.ok(!cur.reviewer);
});

test("only: два исполнителя с одним набором не берут одну задачу дважды", async (t) => {
  const s = await setup(t);
  const ids = ["SPR-1-A-ONE", "SPR-1-A-TWO", "SPR-1-A-THREE", "SPR-1-A-FOUR"];
  for (const id of ids) s.mk(id);
  s.mk("SPR-1-A-SKIP");
  const allowed = new Set(ids);
  const only = (task: Task) => allowed.has(task.id);
  const a = s.pool.startOnly(s.pid, { only });
  const b = s.pool.startOnly(s.pid, { only });
  assert.notEqual(a.name, b.name);
  assert.deepEqual(await Promise.all([a.finished, b.finished]), [ONLY_DONE_REASON, ONLY_DONE_REASON]);
  for (const id of ids) {
    assert.equal(getTask(s.db, s.pid, id)!.status, "done", id);
    assert.equal(takes(s, id), 1, `${id} взята один раз`);
  }
  const owners = new Set(ids.map((id) => getTask(s.db, s.pid, id)!.owner));
  assert.deepEqual([...owners].sort(), [a.name, b.name].sort(), "работали оба");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-SKIP")!.status, "new");
});

test("only + agent — ошибка запуска", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const agent: Agent = { id: 1, name: "ag", role: "worker", engine: "fake", allowed_commands: [] };
  const fake = createFakeAdapter({ delayMs: 10 });
  const r = await runWorker({
    db: s.db,
    board: s.board,
    bus: s.bus,
    projectId: s.pid,
    name: "ag",
    engine: "fake",
    engines: { fake },
    review: false,
    budget: {},
    runStart: nowSecond(),
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
    agent,
    only: () => true,
  });
  assert.ok(r.reason.startsWith("ОШИБКА ЗАПУСКА"), r.reason);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
});
