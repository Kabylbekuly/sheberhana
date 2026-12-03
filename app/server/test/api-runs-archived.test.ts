import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRuns } from "../src/api/runs.ts";

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-runs-arch-")));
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
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }),
    "2026-11-25 10:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  const fake = createFakeAdapter({ delayMs: 10 });
  const pool = createPool({ db, board, bus, mergeQueue, engines: { fake, claude: fake }, pollMs: 20 });
  const app = Fastify();
  registerErrorHandler(app);
  registerRuns(app, { db, pool, mergeQueue });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-X-A", title: "A", scope: ["src/a/"] }));
  return { db, app, id: p.id, base: `/api/projects/${p.id}` };
}

const MSG = "Проект «demo» отключён — верните его в списке проектов, чтобы запускать исполнителей";

test("отключённый проект: запуск — 409, исполнителей нет; после возврата — 201", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.id, { archived: true });

  const r1 = await s.app.inject({ method: "POST", url: s.base + "/runners", payload: { count: 1 } });
  assert.equal(r1.statusCode, 409);
  assert.ok(r1.body.includes(MSG), r1.body);

  const r2 = await s.app.inject({ method: "POST", url: s.base + "/runners/agent", payload: { agent_id: 1 } });
  assert.equal(r2.statusCode, 409);
  assert.ok(r2.body.includes(MSG), r2.body);

  const list = await s.app.inject({ method: "GET", url: s.base + "/runners" });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json(), []);

  updateProject(s.db, s.id, { archived: false });
  const r3 = await s.app.inject({ method: "POST", url: s.base + "/runners", payload: { count: 1 } });
  assert.equal(r3.statusCode, 201, r3.body);
});

test("отключённый проект: runs и stop отвечают как раньше", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.id, { archived: true });
  const runs = await s.app.inject({ method: "GET", url: s.base + "/runs" });
  assert.equal(runs.statusCode, 200);
  assert.deepEqual(runs.json(), []);
  const stop = await s.app.inject({ method: "POST", url: s.base + "/runners/stop", payload: {} });
  assert.equal(stop.statusCode, 200);
  assert.deepEqual(stop.json(), { stopped: [] });
});
