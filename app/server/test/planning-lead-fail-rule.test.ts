import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { setReliabilitySettings } from "../src/db/fallback.ts";
import { getPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { finishRun, getRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { nowSecond } from "../src/core/time.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { createPlanner } from "../src/planning/planner.ts";

// Выбор техлида плана и движка без агента обходит пары, отключённые правилом сбоев.

type Db = ReturnType<typeof openDb>;
const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" };

function adapter(name: string): EngineAdapter {
  return {
    name,
    async *run(): AsyncGenerator<EngineEvent> {
      yield { type: "text", text: "готово" };
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

/** Сбойные запуски техлида на паре: usage «потолок ходов» — сбой пары. */
function failRuns(db: Db, pid: number, engine: string, model: string | null, n = 3): void {
  for (let i = 0; i < n; i++) {
    const r = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine, ...(model ? { model } : {}), started: nowSecond() });
    finishRun(db, r.id, { finished: nowSecond(), status: "error", exit_code: 1, seconds: 5 });
    insertUsage(db, { run_id: r.id, status: "error_max_turns", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" });
  }
}

interface Opts {
  rule?: boolean;
  /** Пары (engine, model), на которых были сбои. */
  fails: Array<[string, string | null]>;
  techleads?: boolean;
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, o: Opts) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-leadrule-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-25 10:00").id;
  setReliabilitySettings(db, { fail_rule: { enabled: o.rule ?? true, days: 7, min_runs: 2, max_failure_share: 0.2 } });
  for (const [e, m] of o.fails) failRuns(db, pid, e, m);
  if (o.techleads !== false) {
    const techlead = getRoleByKey(db, "techlead")!;
    insertModel(db, { provider: "quick", model_id: "quick-big", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
    insertAgent(db, { name: "tl-first", role: "lead", engine: "quick", model: "quick-big", allowed_commands: [], role_id: techlead.id });
    insertAgent(db, { name: "tl-second", role: "lead", engine: "other", allowed_commands: [], role_id: techlead.id });
  }
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const engines = { quick: adapter("quick"), other: adapter("other") };
  const planner = createPlanner({ db, board, bus, engines, plansDir: path.join(root, "plans"), logsDir: path.join(root, "logs") });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const quick = async (text: string, req: { engine?: string } = {}) => {
    const plan = await planner.startQuickTask(pid, { text, ...req });
    await planner.idle();
    return getPlan(db, plan.id)!;
  };
  return { db, quick, planner, pid };
}

test("пара первого техлида отключена — план у второго, в model_reason пропуск", async (t) => {
  const s = await setup(t, { fails: [["quick", "quick-big"]] });
  const plan = await s.quick("цель один");
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(run.agent, "tl-second");
  assert.equal(plan.engine, "other");
  assert.match(run.model_reason ?? "", /пропущены из-за сбоев: quick quick-big пропущена: сбои 100%/);
});

test("все техлиды отключены — без агента, движок правила, причина про сбои", async (t) => {
  const s = await setup(t, { fails: [["quick", "quick-big"], ["other", null]] });
  const plan = await s.quick("цель два");
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(run.agent, "lead");
  assert.equal(plan.engine, "quick");
  assert.match(run.model_reason ?? "", /пропущены из-за сбоев: quick quick-big пропущена.*; other пропущена/);
});

test("движок без агента отключён — берётся следующий вне правила", async (t) => {
  const s = await setup(t, { techleads: false, fails: [["quick", null]] });
  const plan = await s.quick("цель три");
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(plan.engine, "other");
  assert.match(run.model_reason ?? "", /пропущены из-за сбоев: quick пропущена/);
});

test("правило выключено — первый по id техлид, как раньше", async (t) => {
  const s = await setup(t, { rule: false, fails: [["quick", "quick-big"]] });
  const plan = await s.quick("цель четыре");
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(run.agent, "tl-first");
  assert.ok(!(run.model_reason ?? "").includes("пропущены"));
});

test("явный engine в запросе — правило не применяется", async (t) => {
  const s = await setup(t, { fails: [["quick", null], ["quick", "quick-big"]] });
  const plan = await s.quick("цель пять", { engine: "quick" });
  const run = getRun(s.db, plan.run_id!)!;
  assert.equal(plan.engine, "quick");
  assert.equal(run.agent, "lead");
  assert.ok(!(run.model_reason ?? "").includes("пропущены"));
});
