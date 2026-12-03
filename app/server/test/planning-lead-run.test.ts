import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, Run, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRun, getUsage, listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runLead } from "../src/planning/lead-run.ts";
import { runLogPath } from "../src/runner/worker.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-lead-run-")));
  const repo = path.join(root, "repo");
  const outDir = path.join(root, "out");
  const logsDir = path.join(root, "logs");
  fs.mkdirSync(repo);
  fs.mkdirSync(outDir);

  const db = openDb(":memory:");
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }),
    "2026-11-27 10:00",
  );
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, outDir, logsDir, db, pid: project.id, bus, events };
}

test("успешный запуск на поддельном движке: runs, usage, лог, последний текст и порядок событий", async (t) => {
  const s = setup(t);
  const ctrl = new AbortController();
  let startedRun: Run | undefined;

  const res = await runLead(
    { db: s.db, bus: s.bus, logsDir: s.logsDir },
    {
      project_id: s.pid,
      adapter: createFakeAdapter({ delayMs: 5 }),
      engine: "fake",
      model: "fake-1",
      agent: "lead",
      logLabel: "тест",
      model_reason: "тестовая модель",
      cwd: s.repo,
      outDir: s.outDir,
      prompt: "Сделать план",
      maxTurns: 20,
      mainBranch: "main",
      allowedCommands: [],
      signal: ctrl.signal,
      onStart(run) {
        startedRun = run;
      },
    },
  );

  assert.equal(res.outcome, "ok");
  assert.equal(res.lastText, "план готов");
  assert.equal(res.exitCode, 0);
  assert.equal(res.endError, "");
  assert.ok(startedRun);
  assert.equal(startedRun.id, res.run.id);
  assert.equal(startedRun.status, "running");

  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  const savedRun = getRun(s.db, res.run.id)!;
  assert.deepEqual(savedRun, res.run);
  assert.equal(savedRun.role, "lead");
  assert.equal(savedRun.task_id, null);
  assert.equal(savedRun.agent, "lead");
  assert.equal(savedRun.engine, "fake");
  assert.equal(savedRun.model, "fake-1");
  assert.equal(savedRun.status, "ok");
  assert.equal(savedRun.exit_code, 0);
  assert.ok(savedRun.finished);

  assert.ok(res.usage);
  const savedUsage = getUsage(s.db, res.run.id)!;
  assert.deepEqual(savedUsage, res.usage);
  assert.equal(savedUsage.status, "ok");
  assert.equal(savedUsage.cost_usd, 0.25);
  assert.equal(savedUsage.turns, 5);

  // лог записан
  const log = fs.readFileSync(runLogPath(s.logsDir, res.run.id), "utf8");
  assert.match(log, / start lead · тест · fake fake-1 · тестовая модель/);
  assert.match(log, / step Write: /);
  assert.match(log, / text план готов/);
  assert.match(log, / end ok, код 0/);

  // порядок событий: run.started → run.event* (в конце end) → run.finished
  assert.ok(s.events.length >= 4);
  const first = s.events[0]!;
  assert.equal(first.type, "run.started");
  assert.equal(first.run.id, res.run.id);
  assert.equal(first.run.status, "running");

  const last = s.events.at(-1)!;
  assert.equal(last.type, "run.finished");
  assert.equal(last.run.id, res.run.id);
  assert.equal(last.run.status, "ok");
  assert.deepEqual(last.usage, savedUsage);

  const middle = s.events.slice(1, -1);
  assert.ok(middle.length >= 3);
  for (const e of middle) {
    assert.equal(e.type, "run.event");
    assert.equal(e.run_id, res.run.id);
    assert.equal(e.project_id, s.pid);
    assert.equal(e.task_id, null);
  }
  const innerTypes = middle.map((e) => (e.type === "run.event" ? e.event.type : ""));
  assert.ok(innerTypes.includes("step"));
  assert.ok(innerTypes.includes("text"));
  assert.ok(innerTypes.includes("usage"));
  assert.equal(innerTypes.at(-1), "end");
});

test("остановка сигналом на поддельном движке → stopped, без usage", async (t) => {
  const s = setup(t);
  const ctrl = new AbortController();

  s.bus.on((e) => {
    if (e.type === "run.event" && e.event.type === "step") ctrl.abort();
  });

  const res = await runLead(
    { db: s.db, bus: s.bus, logsDir: s.logsDir },
    {
      project_id: s.pid,
      adapter: createFakeAdapter({ delayMs: 5 }),
      engine: "fake",
      agent: "lead",
      cwd: s.repo,
      outDir: s.outDir,
      prompt: "FAKE_PLAN_SLOW",
      maxTurns: 20,
      mainBranch: "main",
      allowedCommands: [],
      signal: ctrl.signal,
    },
  );

  assert.equal(res.outcome, "stopped");
  assert.equal(res.run.status, "stopped");
  assert.equal(res.run.exit_code, null);
  assert.equal(res.usage, null);
  assert.equal(getRun(s.db, res.run.id)!.status, "stopped");
  assert.equal(getUsage(s.db, res.run.id), undefined);

  assert.equal(s.events[0]!.type, "run.started");
  const finished = s.events.at(-1)!;
  assert.equal(finished.type, "run.finished");
  assert.equal(finished.run.status, "stopped");
  assert.equal(finished.usage, null);

  const log = fs.readFileSync(runLogPath(s.logsDir, res.run.id), "utf8");
  assert.match(log, / end stopped, код —/);
});

test("ошибка поддельного движка (FAKE_PLAN_CRASH) → failed, запуск закрыт со статусом error", async (t) => {
  const s = setup(t);
  const ctrl = new AbortController();

  const res = await runLead(
    { db: s.db, bus: s.bus, logsDir: s.logsDir },
    {
      project_id: s.pid,
      adapter: createFakeAdapter({ delayMs: 5 }),
      engine: "fake",
      agent: "lead",
      cwd: s.repo,
      outDir: s.outDir,
      prompt: "FAKE_PLAN_CRASH",
      maxTurns: 20,
      mainBranch: "main",
      allowedCommands: [],
      signal: ctrl.signal,
    },
  );

  assert.equal(res.outcome, "failed");
  assert.equal(res.run.status, "error");
  assert.equal(res.run.exit_code, 3);
  assert.equal(res.endError, "движок упал");
  assert.equal(res.usage, null);
  assert.equal(getRun(s.db, res.run.id)!.status, "error");
  assert.equal(getUsage(s.db, res.run.id), undefined);

  assert.equal(s.events[0]!.type, "run.started");
  const finished = s.events.at(-1)!;
  assert.equal(finished.type, "run.finished");
  assert.equal(finished.run.status, "error");
  assert.equal(finished.usage, null);
});

test("исключение адаптера и поток без end → failed, запуск не остаётся running", async (t) => {
  const s = setup(t);
  const boom: EngineAdapter = {
    name: "boom",
    async *run(): AsyncIterable<EngineEvent> {
      throw new Error("сломался");
    },
  };
  const r1 = await runLead(
    { db: s.db, bus: s.bus },
    {
      project_id: s.pid,
      adapter: boom,
      engine: "boom",
      agent: "lead",
      cwd: s.repo,
      outDir: s.outDir,
      prompt: "x",
      maxTurns: 10,
      mainBranch: "main",
      allowedCommands: [],
      signal: new AbortController().signal,
    },
  );
  assert.equal(r1.outcome, "failed");
  assert.equal(r1.run.status, "error");
  assert.equal(r1.endError, "сломался");
  assert.equal(getRun(s.db, r1.run.id)!.status, "error");

  const abrupt: EngineAdapter = {
    name: "abrupt",
    async *run(): AsyncIterable<EngineEvent> {
      yield { type: "text", text: "обрыв" };
    },
  };
  const r2 = await runLead(
    { db: s.db, bus: s.bus },
    {
      project_id: s.pid,
      adapter: abrupt,
      engine: "abrupt",
      agent: "lead",
      cwd: s.repo,
      outDir: s.outDir,
      prompt: "x",
      maxTurns: 10,
      mainBranch: "main",
      allowedCommands: [],
      signal: new AbortController().signal,
    },
  );
  assert.equal(r2.outcome, "failed");
  assert.equal(r2.run.status, "error");
  assert.equal(r2.lastText, "обрыв");
  assert.match(r2.endError, /без end/);
  assert.equal(getRun(s.db, r2.run.id)!.status, "error");
});

test("пустая сессия доски отвечает «недоступно», параметры задания и последний текст сохраняются", async (t) => {
  const s = setup(t);
  const kbDir = path.join(s.root, "kb");
  fs.mkdirSync(kbDir);
  let seenJob: EngineJob | undefined;
  const answers: Array<{ ok: boolean; message: string }> = [];

  const adapter: EngineAdapter = {
    name: "inspect",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seenJob = job;
      answers.push(
        await job.session.note("заметка"),
        await job.session.hold("причина"),
        await job.session.done(),
        await job.session.approve("ок"),
        await job.session.reject("нет"),
      );
      yield { type: "text", text: "первый ответ" };
      yield { type: "step", text: "думаю" };
      yield { type: "text", text: "финальный ответ" };
      yield { type: "text", text: "   \n" };
      yield { type: "usage", status: "ok", turns: 2, input: 10, output: 20, cache_read: 0, cache_write: 0, cost_usd: 0.02, model: "m-1" };
      yield { type: "end", exit_code: 0 };
    },
  };

  const res = await runLead(
    { db: s.db, bus: s.bus },
    {
      project_id: s.pid,
      adapter,
      engine: "inspect",
      model: "m-1",
      agent: "architect",
      cwd: s.repo,
      outDir: s.outDir,
      kbDir,
      prompt: "обсудим",
      maxTurns: 15,
      mainBranch: "develop",
      allowedCommands: ["npm test"],
      signal: new AbortController().signal,
    },
  );

  assert.equal(res.outcome, "ok");
  assert.equal(res.lastText, "финальный ответ");
  assert.ok(seenJob);
  assert.equal(seenJob.role, "lead");
  assert.equal(seenJob.agent, "architect");
  assert.equal(seenJob.taskId, null);
  assert.equal(seenJob.taskFile, null);
  assert.equal(seenJob.cwd, s.repo);
  assert.equal(seenJob.outDir, s.outDir);
  assert.equal(seenJob.kbDir, kbDir);
  assert.equal(seenJob.model, "m-1");
  assert.equal(seenJob.maxTurns, 15);
  assert.equal(seenJob.mainBranch, "develop");
  assert.deepEqual(seenJob.allowedCommands, ["npm test"]);
  assert.equal(seenJob.readOnly, undefined);
  assert.equal(seenJob.textOnly, undefined);

  assert.equal(answers.length, 5);
  for (const a of answers) {
    assert.equal(a.ok, false);
    assert.match(a.message, /недоступно/i);
  }
});

test("расход со статусом не ok (max_turns) → outcome failed, usage записан", async (t) => {
  const s = setup(t);
  const adapter: EngineAdapter = {
    name: "capped",
    async *run(): AsyncIterable<EngineEvent> {
      yield { type: "text", text: "не успел" };
      yield { type: "usage", status: "max_turns", turns: 10, input: 5, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };

  const res = await runLead(
    { db: s.db, bus: s.bus },
    {
      project_id: s.pid,
      adapter,
      engine: "capped",
      agent: "lead",
      cwd: s.repo,
      outDir: s.outDir,
      prompt: "x",
      maxTurns: 10,
      mainBranch: "main",
      allowedCommands: [],
      signal: new AbortController().signal,
    },
  );

  assert.equal(res.outcome, "failed");
  assert.equal(res.run.status, "max_turns");
  assert.equal(res.lastText, "не успел");
  assert.equal(res.usage?.status, "max_turns");
  assert.equal(getUsage(s.db, res.run.id)?.status, "max_turns");
});

test("textOnly и readOnly из LeadRunSpec передаются в EngineJob", async (t) => {
  const s = setup(t);
  const seen: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "inspect",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seen.push(job);
      yield { type: "text", text: "ок" };
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield { type: "end", exit_code: 0 };
    },
  };
  const base = {
    project_id: s.pid,
    adapter,
    engine: "inspect",
    agent: "lead",
    cwd: s.repo,
    prompt: "x",
    maxTurns: 4,
    mainBranch: "main",
    signal: new AbortController().signal,
  };
  await runLead({ db: s.db, bus: s.bus }, { ...base, textOnly: true });
  await runLead({ db: s.db, bus: s.bus }, { ...base, readOnly: true, textOnly: true });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.textOnly, true);
  assert.equal(seen[0]!.readOnly, undefined);
  assert.equal(seen[1]!.textOnly, true);
  assert.equal(seen[1]!.readOnly, true);
});
