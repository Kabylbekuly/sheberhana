import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, RunnerSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { runningRuns } from "../src/db/runs.ts";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import { agentStates } from "../src/runner/agent-state.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(t: import("node:test").TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agent-state-")));
  const repo = path.join(root, "demo");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-25 10:00").id;
  const fake = createFakeAdapter({ delayMs: 10 });
  const jobs: EngineJob[] = [];
  const adapter = {
    ...fake,
    async *run(job: EngineJob) {
      jobs.push(job);
      yield* fake.run(job);
    },
  };
  const bus = new EventBus();
  const events: Extract<ServerEvent, { type: "runner.state" }>[] = [];
  bus.on((e) => {
    if (e.type === "runner.state") events.push(e);
  });
  const app = buildApp({ db, token: TOKEN, version: "1.0.0", bus, engines: { fake: adapter, claude: adapter }, pollMs: 20 });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const create = async (id: string) => {
    const c = await app.inject({ method: "POST", url: `/api/projects/${pid}/tasks`, headers: auth, payload: CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }) });
    assert.equal(c.statusCode, 201, c.body);
  };
  const runner = async () => {
    const r = await app.inject({ method: "GET", url: "/api/runners", headers: auth });
    return z.array(RunnerSchema).parse(r.json())[0];
  };
  return { app, db, pid, jobs, events, bus, create, runner };
}

test("состояние агента: working → permission → question → working → finished в REST и на шине, без смены статуса", async (t) => {
  const s = await setup(t);
  await s.create("SPR-1-A-SLOW");
  assert.equal((await s.app.inject({ method: "POST", url: `/api/projects/${s.pid}/runners`, headers: auth, payload: { count: 1 } })).statusCode, 201);
  await until(() => runningRuns(s.db, s.pid).length === 1 && s.jobs.length === 1);
  const run = runningRuns(s.db, s.pid)[0]!;
  const job = s.jobs[0]!;
  assert.equal((await s.runner())?.agent_state, undefined);

  for (const state of ["working", "permission", "question", "working", "finished"] as const) {
    s.events.length = 0;
    job.onAgentState!({ state, source: "hook" });
    const r = await s.runner();
    assert.equal(r?.agent_state?.state, state);
    assert.equal(r?.agent_state?.run_id, run.id);
    const ev = s.events.at(-1);
    assert.deepEqual(ev?.agent_state, r?.agent_state, "шина и REST видят одно и то же");
  }
  // задача осталась в работе: hook статус не меняет
  const task = s.db.prepare("SELECT status FROM tasks WHERE id = ?").get("SPR-1-A-SLOW") as { status: string };
  assert.equal(task.status, "work");
  // ручная остановка во время ожидания работает
  job.onAgentState!({ state: "permission", source: "hook" });
  const stop = await s.app.inject({ method: "POST", url: "/api/runners/stop", headers: auth });
  assert.equal(stop.statusCode, 200);
  assert.deepEqual(await s.runner(), undefined);
  assert.equal(agentStates(s.bus).get(s.pid, "dev-1"), undefined);
});

test("состояние агента: поздний сигнал прежнего запуска не влияет на новый", async (t) => {
  const s = await setup(t);
  await s.create("SPR-1-A-SLOW");
  await s.app.inject({ method: "POST", url: `/api/projects/${s.pid}/runners`, headers: auth, payload: { count: 1 } });
  await until(() => s.jobs.length === 1 && runningRuns(s.db, s.pid).length === 1);
  const first = s.jobs[0]!;
  first.onAgentState!({ state: "question", source: "hook" });
  assert.equal((await s.runner())?.agent_state?.state, "question");
  // новая попытка того же исполнителя (канал нового запуска) снимает прежнее состояние
  const run1 = runningRuns(s.db, s.pid)[0]!;
  const states = agentStates(s.bus);
  const name = (await s.runner())!.name;
  const next = states.open(s.pid, name, run1.id + 100);
  assert.equal(states.get(s.pid, name), undefined, "новая попытка начинается без снимка");
  first.onAgentState!({ state: "permission", source: "hook" });
  assert.equal(states.get(s.pid, name), undefined, "поздний сигнал прежней попытки игнорируется");
  assert.equal((await s.runner())?.agent_state, undefined);
  assert.equal(next.update({ state: "working", source: "hook" }), true);
  assert.equal(states.get(s.pid, name)?.run_id, run1.id + 100);
  assert.equal(next.close(), true);
  assert.equal(next.close(), false);
  assert.equal(next.update({ state: "finished", source: "hook" }), false);
  await s.app.inject({ method: "POST", url: "/api/runners/stop", headers: auth });
});
