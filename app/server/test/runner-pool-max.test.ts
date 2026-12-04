import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { gitOk } from "../src/git/exec.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

// «Запустить» на странице «Исполнители» (POST /api/projects/:pid/runners → pool.start) держит тот же предел проекта
// «Исполнителей одновременно» (max_runners), что автоплей и «Запустить сейчас»: лишних не запускает и говорит почему.

async function mkRepo(root: string): Promise<string> {
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

test("pool.start: не больше max_runners живых; сверх предела — предупреждение, на пределе — отказ", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pool-max-")));
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: await mkRepo(root), max_runners: 2 }), "2026-12-05 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "x", scope: ["src/a/"] }));
  const fake = createFakeAdapter({ delayMs: 2000 });
  const pool = createPool({ db, board, bus: new EventBus(), mergeQueue: createMergeQueue({ db, board }), engines: { fake, claude: fake }, pollMs: 20 });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const r = await pool.start(pid, { count: 3 });
  assert.equal(r.started.length, 2);
  assert.match(r.warning ?? "", /^Запущено 2 из 3: исполнителей уже 2 из 2 — это предел проекта/);
  assert.equal(pool.list(pid).filter((e) => e.alive).length, 2);

  await assert.rejects(pool.start(pid, { count: 1 }), (e: unknown) => {
    assert.ok(e instanceof BoardError);
    assert.equal(e.code, "conflict");
    assert.match(e.message, /^Исполнитель не запущен: исполнителей уже 2 из 2 — это предел проекта \(«Исполнителей одновременно» в настройках проекта\)$/);
    return true;
  });
  assert.equal(pool.list(pid).filter((e) => e.alive).length, 2);
});
