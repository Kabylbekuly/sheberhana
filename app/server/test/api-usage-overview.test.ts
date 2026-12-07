import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ApiErrorSchema, CreateProjectSchema, UsageOverviewSchema, UsageSummarySchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { nowSecond } from "../src/core/time.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { buildQuota, saveLimitSnapshots } from "../src/db/quota.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

type After = { after: (fn: () => void | Promise<void>) => void };

function setup(t: After) {
  const db = openDb(":memory:");
  const p1 = insertProject(db, CreateProjectSchema.parse({ name: "one", path: "/tmp/p-overview-1" }), "2026-12-01 00:00");
  const p2 = insertProject(db, CreateProjectSchema.parse({ name: "two", path: "/tmp/p-overview-2" }), "2026-12-01 00:00");
  const app = buildApp({ db, token: TOKEN, version: "t" });
  t.after(() => app.close());
  const get = (url: string) => app.inject({ method: "GET", url, headers: AUTH });
  return { db, get, p1: p1.id, p2: p2.id };
}

function seed(
  db: DatabaseSync,
  projectId: number,
  started: string,
  cost: number,
  opts: { status?: string; input?: number; agentId?: number } = {},
): void {
  const r = insertRun(db, {
    project_id: projectId,
    task_id: null,
    agent: "dev-1",
    ...(opts.agentId !== undefined ? { agent_id: opts.agentId } : {}),
    role: "worker",
    engine: "claude",
    started,
  });
  insertUsage(db, {
    run_id: r.id,
    status: opts.status ?? "ok",
    turns: 1,
    input: opts.input ?? 10,
    output: 1,
    cache_read: 0,
    cache_write: 0,
    cost_usd: cost,
    model: "opus",
  });
}

test("сводка одним запросом: итоги, дни по возрастанию, сходимость с /api/usage?by=day", async (t) => {
  const s = setup(t);
  // день 2 дороже дня 1: rows usageSummary отсортированы по убыванию цены — ряд дней обязан развернуться
  seed(s.db, s.p1, "2026-12-01 10:00:00", 0.1);
  seed(s.db, s.p1, "2026-12-02 10:00:00", 0.2, { status: "error", input: 20 });
  seed(s.db, s.p2, "2026-12-03 10:00:00", 5);

  const res = await s.get(`/api/usage/overview?period=all&project=${s.p1}`);
  assert.equal(res.statusCode, 200);
  const o = UsageOverviewSchema.parse(res.json());
  assert.equal(o.period, "all");
  assert.equal(o.total.runs, 2);
  assert.equal(o.failed, 1);
  assert.deepEqual(
    o.days.map((d) => d.day),
    ["2026-12-01", "2026-12-02"],
  );
  assert.deepEqual(o.days[0], { day: "2026-12-01", runs: 1, tokens: 11, cost_usd: 0.1 });
  assert.deepEqual(o.days[1], { day: "2026-12-02", runs: 1, tokens: 21, cost_usd: 0.2 });
  const costSum = o.days.reduce((a, d) => a + d.cost_usd, 0);
  assert.ok(Math.abs(costSum - o.total.cost_usd) < 1e-9, `сумма дней ${costSum} != итог ${o.total.cost_usd}`);
  assert.equal(o.days.reduce((a, d) => a + d.tokens, 0), o.total.tokens);
  assert.equal(o.days.reduce((a, d) => a + d.runs, 0), o.total.runs);

  const byDay = UsageSummarySchema.parse((await s.get(`/api/usage?by=day&period=all&project=${s.p1}`)).json());
  assert.deepEqual(o.total, byDay.total);
  assert.equal(o.failed, byDay.failed);
});

test("period по умолчанию — week: свежий запуск попадает в сводку", async (t) => {
  const s = setup(t);
  seed(s.db, s.p1, nowSecond(), 0.25);
  const o = UsageOverviewSchema.parse((await s.get("/api/usage/overview")).json());
  assert.equal(o.period, "week");
  assert.equal(o.total.runs, 1);
  assert.equal(o.days.length, 1);
});

test("фильтр project: чужие запуски не попадают; неизвестный проект — 404", async (t) => {
  const s = setup(t);
  seed(s.db, s.p1, "2026-12-01 10:00:00", 0.1);
  seed(s.db, s.p2, "2026-12-02 10:00:00", 5);

  const o1 = UsageOverviewSchema.parse((await s.get(`/api/usage/overview?period=all&project=${s.p1}`)).json());
  assert.equal(o1.total.runs, 1);
  assert.deepEqual(o1.days.map((d) => d.day), ["2026-12-01"]);
  const o2 = UsageOverviewSchema.parse((await s.get(`/api/usage/overview?period=all&project=${s.p2}`)).json());
  assert.equal(o2.total.runs, 1);
  assert.equal(o2.total.cost_usd, 5);
  const all = UsageOverviewSchema.parse((await s.get("/api/usage/overview?period=all")).json());
  assert.equal(all.total.runs, 2);

  for (const raw of ["999", "abc"]) {
    const res = await s.get(`/api/usage/overview?project=${raw}`);
    assert.equal(res.statusCode, 404, raw);
    assert.equal(ApiErrorSchema.parse(res.json()).error, "not_found");
  }
});

test("неверный period — 400 со списком допустимых", async (t) => {
  const s = setup(t);
  const res = await s.get("/api/usage/overview?period=year");
  assert.equal(res.statusCode, 400);
  const err = ApiErrorSchema.parse(res.json());
  assert.equal(err.error, "bad_request");
  assert.match(err.message, /period.*week, prev_week, all/);
});

test("агент: фильтр по номеру, нечисловой — 400, неизвестный — 404", async (t) => {
  const s = setup(t);
  const agent = insertAgent(s.db, { name: "dev-1", role: "worker", engine: "claude", allowed_commands: [] });
  seed(s.db, s.p1, "2026-12-01 10:00:00", 0.1, { agentId: agent.id });
  seed(s.db, s.p1, "2026-12-02 10:00:00", 0.2);

  const mine = UsageOverviewSchema.parse((await s.get(`/api/usage/overview?period=all&agent=${agent.id}`)).json());
  assert.equal(mine.total.runs, 1);
  assert.deepEqual(mine.days.map((d) => d.day), ["2026-12-01"]);

  const bad = await s.get("/api/usage/overview?agent=abc");
  assert.equal(bad.statusCode, 400);
  assert.equal(ApiErrorSchema.parse(bad.json()).error, "bad_request");

  const missing = await s.get("/api/usage/overview?agent=999");
  assert.equal(missing.statusCode, 404);
  assert.equal(ApiErrorSchema.parse(missing.json()).error, "not_found");
});

test("limits есть для каждого движка buildQuota и берутся из снимка лимита", async (t) => {
  const s = setup(t);
  const now = nowSecond();
  saveLimitSnapshots(s.db, "claude", null, [{ window: "seven_day", utilization: 0.4, resets_at: nowSecond(new Date(Date.now() + 48 * 3_600_000)) }], now);

  const o = UsageOverviewSchema.parse((await s.get("/api/usage/overview")).json());
  assert.deepEqual(o.limits.map((l) => l.engine), buildQuota(s.db).engines.map((e) => e.engine));
  const claude = o.limits.find((l) => l.engine === "claude");
  assert.ok(claude);
  assert.equal(claude.source, "engine");
  assert.ok(Math.abs((claude.used_pct ?? -1) - 40) < 1e-9);
  assert.ok(Math.abs((claude.left_pct ?? -1) - 60) < 1e-9);
});

test("reconcile_available — по PATH, без запуска ccusage", async (t) => {
  const s = setup(t);
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-overview-bin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  process.env.PATH = "";
  const none = UsageOverviewSchema.parse((await s.get("/api/usage/overview")).json());
  assert.equal(none.reconcile_available, false);

  process.env.PATH = dir;
  const empty = UsageOverviewSchema.parse((await s.get("/api/usage/overview")).json());
  assert.equal(empty.reconcile_available, false);

  // ccusage пишет маркер при запуске: обработчик обязан только найти файл, не запускать его
  const marker = path.join(dir, "ran.txt");
  fs.writeFileSync(path.join(dir, "ccusage"), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
  const found = UsageOverviewSchema.parse((await s.get("/api/usage/overview")).json());
  assert.equal(found.reconcile_available, true);
  assert.equal(fs.existsSync(marker), false, "ccusage не должен запускаться");
});