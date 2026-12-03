import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, TaskDiffSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { updateTask } from "../src/db/tasks.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree } from "../src/git/worktree.ts";

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-apidiff-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-11-25 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  t.after(() => void app.close());
  return { app, repo, db, pid: p.id, base: `/api/projects/${p.id}` };
}

test("diff: задача без ветки — none, с веткой — worktree и branch", async (t) => {
  const s = await setup(t);
  const c = await s.app.inject({
    method: "POST",
    url: s.base + "/tasks",
    payload: { id: "SPR-1-X-A", title: "Задача", scope: ["a.txt"] },
  });
  assert.equal(c.statusCode, 201, c.body);

  let res = await s.app.inject({ method: "GET", url: s.base + "/tasks/SPR-1-X-A/diff" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(TaskDiffSchema.parse(res.json()).source, "none");

  const { path: wt } = await ensureTaskWorktree(s.repo, "SPR-1-X-A");
  fs.writeFileSync(path.join(wt, "a.txt"), "a\nb\n");
  await gitOk(wt, ["commit", "-q", "-am", "work"]);
  res = await s.app.inject({ method: "GET", url: s.base + "/tasks/SPR-1-X-A/diff" });
  assert.equal(res.statusCode, 200, res.body);
  const d = TaskDiffSchema.parse(res.json());
  assert.equal(d.source, "worktree");
  assert.equal(d.id, "SPR-1-X-A");
  assert.deepEqual(d.files, [{ path: "a.txt", status: "modified", added: 1, removed: 0 }]);
  assert.match(d.patch, /^\+b$/m);

  await gitOk(s.repo, ["worktree", "remove", "--force", wt]);
  res = await s.app.inject({ method: "GET", url: s.base + "/tasks/SPR-1-X-A/diff" });
  assert.equal(TaskDiffSchema.parse(res.json()).source, "branch");

  // слияние --no-ff, ветка удалена, в задаче остался merged
  await gitOk(s.repo, ["merge", "--no-ff", "-q", "-m", "merge", "task/SPR-1-X-A"]);
  const merged = (await gitOk(s.repo, ["rev-parse", "--short", "HEAD"])).stdout.trim();
  await gitOk(s.repo, ["branch", "-d", "task/SPR-1-X-A"]);
  updateTask(s.db, s.pid, "SPR-1-X-A", { merged });
  res = await s.app.inject({ method: "GET", url: s.base + "/tasks/SPR-1-X-A/diff" });
  assert.equal(res.statusCode, 200, res.body);
  const m = TaskDiffSchema.parse(res.json());
  assert.equal(m.source, "merged");
  assert.deepEqual(m.files, d.files);
});

test("diff: неизвестная задача и проект — 404", async (t) => {
  const s = await setup(t);
  const a = await s.app.inject({ method: "GET", url: s.base + "/tasks/SPR-9-X-B/diff" });
  assert.equal(a.statusCode, 404);
  const b = await s.app.inject({ method: "GET", url: "/api/projects/9999/tasks/SPR-1-X-A/diff" });
  assert.equal(b.statusCode, 404);
});
