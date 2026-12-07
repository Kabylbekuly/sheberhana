import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  CreateTaskSchema,
  RunSchema,
  RunnerSchema,
  StartRunnersResultSchema,
  UsageSchema,
  UsageSummarySchema,
} from "@sheberhana/shared";
import type { Agent } from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { getTask } from "../src/db/tasks.ts";
import { runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRuns } from "../src/api/runs.ts";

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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agent-launch-")));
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
  const app = Fastify();
  registerErrorHandler(app);
  registerRuns(app, { db, pool, mergeQueue });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const agent = (a: Partial<Omit<Agent, "id">> & { name: string }): Agent =>
    insertAgent(db, { role: "worker", engine: "fake", allowed_commands: [], ...a });
  const model = (model_id: string, connection: "cli" | "api_key") =>
    insertModel(db, {
      provider: "fake",
      model_id,
      connection,
      price_input: 0,
      price_output: 0,
      price_cache_read: 0,
      price_cache_write: 0,
    });
  return { db, pid, pid2, app, mk, agent, model, base: `/api/projects/${pid}` };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("POST /runners/agent: агент берёт задачу, расход агента — отдельно", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "alice" });
  s.mk("SPR-1-A-ONE");
  const res = await s.app.inject({ method: "POST", url: s.base + "/runners/agent", payload: { agent_id: a.id } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(StartRunnersResultSchema.parse(res.json()).started, ["alice"]);
  await until(() => getTask(s.db, s.pid, "SPR-1-A-ONE")!.status === "done");
  await until(() => runningRuns(s.db, s.pid).length === 0);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.owner, "alice");

  const list = z.array(RunnerSchema).parse((await s.app.inject({ method: "GET", url: s.base + "/runners" })).json());
  assert.equal(list[0]!.agent_id, a.id);
  assert.equal(list[0]!.role, "worker");

  // alice может ещё опрашивать доску и забрать следующую задачу вместо dev-1 — останавливаем её
  // (если она уже вышла сама, stop вернёт пустой список — это тоже нормально)
  const stopped = await s.app.inject({ method: "POST", url: s.base + "/runners/stop", payload: { name: "alice" } });
  assert.equal(stopped.statusCode, 200);

  // прежний запуск безымянных — как раньше
  s.mk("SPR-1-A-TWO");
  const old = await s.app.inject({ method: "POST", url: s.base + "/runners", payload: { count: 1 } });
  assert.equal(old.statusCode, 201);
  assert.deepEqual(StartRunnersResultSchema.parse(old.json()).started, ["dev-1"]);
  await until(() => getTask(s.db, s.pid, "SPR-1-A-TWO")!.status === "done");
  await until(() => runningRuns(s.db, s.pid).length === 0);

  const runs = await s.app.inject({ method: "GET", url: s.base + "/runs?task=SPR-1-A-ONE" });
  const items = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() })).parse(runs.json());
  assert.equal(items[0]!.run.agent_id, a.id);

  const mine = await s.app.inject({ method: "GET", url: `/api/usage?by=day&agent=${a.id}` });
  assert.equal(mine.statusCode, 200);
  const u = UsageSummarySchema.parse(mine.json());
  assert.equal(u.total.runs, 1);
  assert.equal(u.total.cost_usd, 0.25);
  const byTask = UsageSummarySchema.parse(
    (await s.app.inject({ method: "GET", url: `/api/usage?by=task&project=${s.pid}&agent=${a.id}` })).json(),
  );
  assert.deepEqual(
    byTask.rows.map((r) => r.key),
    ["SPR-1-A-ONE"],
  );
  const all = UsageSummarySchema.parse((await s.app.inject({ method: "GET", url: "/api/usage?by=day" })).json());
  assert.equal(all.total.runs, 2);

  const bad = await s.app.inject({ method: "GET", url: "/api/usage?by=day&agent=abc" });
  assert.equal(bad.statusCode, 400);
  const missing = await s.app.inject({ method: "GET", url: "/api/usage?by=day&agent=999" });
  assert.equal(missing.statusCode, 404);
});

test("POST /runners/agent: ошибки 400/404/409", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "alice" });
  const post = (url: string, payload: unknown) => s.app.inject({ method: "POST", url, payload: payload as object });

  s.mk("SPR-1-A-SLOW");
  const first = await post(s.base + "/runners/agent", { agent_id: a.id });
  assert.equal(first.statusCode, 201);
  await until(() => runningRuns(s.db, s.pid).length === 1);
  const again = await post(s.base + "/runners/agent", { agent_id: a.id });
  assert.equal(again.statusCode, 409);
  ApiErrorSchema.parse(again.json());
  const other = await post(`/api/projects/${s.pid2}/runners/agent`, { agent_id: a.id });
  assert.equal(other.statusCode, 409);

  const lead = s.agent({ name: "boss", role: "lead" });
  const rl = await post(s.base + "/runners/agent", { agent_id: lead.id });
  assert.equal(rl.statusCode, 400);
  assert.match(JSON.stringify(rl.json()), /lead пока не запускается/);

  const rev = s.agent({ name: "rev", role: "reviewer" });
  assert.equal((await post(s.base + "/runners/agent", { agent_id: rev.id })).statusCode, 400);

  s.model("keyed", "api_key");
  const keyed = s.agent({ name: "keyed", model: "keyed" });
  const rk = await post(s.base + "/runners/agent", { agent_id: keyed.id });
  assert.equal(rk.statusCode, 400);
  assert.match(JSON.stringify(rk.json()), /модель keyed — по ключу API: только на движке claude-api/);

  assert.equal((await post(s.base + "/runners/agent", { agent_id: 999 })).statusCode, 404);
  assert.equal((await post("/api/projects/999/runners/agent", { agent_id: a.id })).statusCode, 404);
  assert.equal((await post(s.base + "/runners/agent", { agent_id: "x" })).statusCode, 400);
  assert.equal((await post(s.base + "/runners/agent", {})).statusCode, 400);

  const stop = await post(s.base + "/runners/stop", { name: "alice" });
  assert.deepEqual(stop.json(), { stopped: ["alice"] });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-SLOW")!.status, "new");
  assert.equal((await post(s.base + "/runners/agent", { agent_id: a.id })).statusCode, 201);
});
