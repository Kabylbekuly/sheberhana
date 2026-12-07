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
  MergeResultSchema,
  RunSchema,
  RunnerSchema,
  StartRunnersResultSchema,
  UsageSchema,
  UsageSummarySchema,
} from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { insertRun, insertUsage, runningRuns } from "../src/db/runs.ts";
import { saveLimitSnapshots } from "../src/db/quota.ts";
import { nowSecond } from "../src/core/time.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRuns } from "../src/api/runs.ts";

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-runs-")));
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
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt", review: false }),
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
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  return { db, pid, app, mk, base: `/api/projects/${pid}` };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("неверный потолок — 400, исполнители не запущены", async (t) => {
  const s = await setup(t);
  for (const payload of [
    { count: 1, budget_usd: "abc" },
    { count: 1, budget_tokens: 1.5 },
  ]) {
    const res = await s.app.inject({ method: "POST", url: s.base + "/runners", payload });
    assert.equal(res.statusCode, 400);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "bad_request");
  }
  const list = await s.app.inject({ method: "GET", url: s.base + "/runners" });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json(), []);
});

test("запуск, запуски с расходом и сводка по задачам", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const res = await s.app.inject({ method: "POST", url: s.base + "/runners", payload: { count: 1 } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(StartRunnersResultSchema.parse(res.json()).started, ["dev-1"]);
  await until(() => getTask(s.db, s.pid, "SPR-1-A-ONE")!.status === "done");
  await until(() => runningRuns(s.db, s.pid).length === 0);

  const runs = await s.app.inject({ method: "GET", url: s.base + "/runs?task=SPR-1-A-ONE" });
  assert.equal(runs.statusCode, 200);
  const items = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() })).parse(runs.json());
  assert.equal(items.length, 1);
  assert.equal(items[0]!.usage?.cost_usd, 0.25);

  const sum = await s.app.inject({ method: "GET", url: "/api/usage?by=task&project=" + s.pid });
  assert.equal(sum.statusCode, 200);
  const u = UsageSummarySchema.parse(sum.json());
  assert.deepEqual(
    u.rows.map((r) => r.key),
    ["SPR-1-A-ONE"],
  );
  const all = await s.app.inject({ method: "GET", url: "/api/usage?by=task" });
  assert.equal(UsageSummarySchema.parse(all.json()).rows.length, 1);

  const bad = await s.app.inject({ method: "GET", url: "/api/usage?by=nope" });
  assert.equal(bad.statusCode, 400);
});

test("расход в процентах недели: разрезы, период, лимиты и week_pct запусков", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ROOT");
  s.db.prepare("UPDATE tasks SET parent_id = 'SPR-1-A-ROOT' WHERE id = ?").run(s.mk("SPR-1-A-ROOT_SUB").id);
  const now = nowSecond();
  const seed = (task: string, cost: number, model: string) => {
    const r = insertRun(s.db, { project_id: s.pid, task_id: task, agent: "dev-1", role: "worker", engine: "claude", started: now });
    insertUsage(s.db, { run_id: r.id, status: "ok", turns: 1, input: 10, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model });
  };
  seed("SPR-1-A-ROOT", 3, "opus");
  seed("SPR-1-A-ROOT_SUB", 1, "haiku");
  saveLimitSnapshots(s.db, "claude", null, [{ window: "seven_day", utilization: 0.4, resets_at: nowSecond(new Date(Date.now() + 48 * 3_600_000)) }], now);

  for (const by of ["feature", "project", "agent", "model", "task", "run"]) {
    const res = await s.app.inject({ method: "GET", url: `/api/usage?by=${by}&period=week` });
    assert.equal(res.statusCode, 200, by);
    const u = UsageSummarySchema.parse(res.json());
    assert.ok(Math.abs((u.total.week_pct ?? -1) - 40) < 1e-9, `${by}: итог ${u.total.week_pct}`);
    const sum = u.rows.reduce((a, r) => a + (r.week_pct ?? 0), 0);
    assert.ok(Math.abs(sum - 40) < 1e-9, `${by}: сумма строк ${sum}`);
    assert.equal(u.total.estimate, false);
    const claude = u.limits?.find((l) => l.engine === "claude");
    assert.equal(claude?.source, "engine");
    assert.ok(Math.abs((claude?.used_pct ?? -1) - 40) < 1e-9);
  }
  const feature = UsageSummarySchema.parse((await s.app.inject({ method: "GET", url: "/api/usage?by=feature" })).json());
  assert.deepEqual(feature.rows.map((r) => r.key), ["SPR-1-A-ROOT"], "подзадача — в строке корня, period по умолчанию week");

  const bad = await s.app.inject({ method: "GET", url: "/api/usage?by=task&period=year" });
  assert.equal(bad.statusCode, 400);

  const runs = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() })).parse(
    (await s.app.inject({ method: "GET", url: s.base + "/runs" })).json(),
  );
  const pcts = runs.map((x) => x.run.week_pct ?? -1).sort((a, b) => a - b);
  assert.ok(Math.abs(pcts[0]! - 10) < 1e-9 && Math.abs(pcts[1]! - 30) < 1e-9, `week_pct запусков: ${pcts}`);
  assert.ok(runs.every((x) => x.run.estimate === false));
});

test("stop останавливает SLOW; лог и reap", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-SLOW");
  await s.app.inject({ method: "POST", url: s.base + "/runners", payload: { count: 1 } });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  const list = await s.app.inject({ method: "GET", url: s.base + "/runners" });
  assert.equal(z.array(RunnerSchema).parse(list.json())[0]!.alive, true);
  const log = await s.app.inject({ method: "GET", url: s.base + "/runners/dev-1/log" });
  assert.ok((log.json().lines as string[]).length > 0);
  const stop = await s.app.inject({ method: "POST", url: s.base + "/runners/stop" });
  assert.equal(stop.statusCode, 200);
  assert.deepEqual(stop.json(), { stopped: ["dev-1"] });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-SLOW")!.status, "new");
  const reap = await s.app.inject({ method: "POST", url: s.base + "/reap", payload: { minutes: 0 } });
  assert.deepEqual(reap.json(), { returned: [] });
});

test("merge вливает закрытую задачу", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  await s.app.inject({ method: "POST", url: s.base + "/runners", payload: { count: 1 } });
  await until(() => getTask(s.db, s.pid, "SPR-1-A-ONE")!.status === "done");
  await until(() => runningRuns(s.db, s.pid).length === 0);
  await s.app.inject({ method: "POST", url: s.base + "/runners/stop" });
  const res = await s.app.inject({ method: "POST", url: s.base + "/merge", payload: {} });
  assert.equal(res.statusCode, 200);
  const out = z.array(MergeResultSchema).parse(res.json());
  assert.deepEqual(
    out.map((r) => [r.id, r.result]),
    [["SPR-1-A-ONE", "merged"]],
  );
});

test("проект не найден — 404", async (t) => {
  const s = await setup(t);
  for (const [method, url] of [
    ["GET", "/api/projects/999/runners"],
    ["POST", "/api/projects/999/merge"],
    ["GET", "/api/projects/999/runs"],
    ["GET", "/api/usage?by=task&project=999"],
  ] as const) {
    const res = await s.app.inject({ method, url });
    assert.equal(res.statusCode, 404, url);
  }
});
