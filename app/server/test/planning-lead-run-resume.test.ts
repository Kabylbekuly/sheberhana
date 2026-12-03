import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRun, getUsage, listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runLead, type LeadRunSpec } from "../src/planning/lead-run.ts";
import { runLogPath } from "../src/runner/worker.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-lead-resume-")));
  const repo = path.join(root, "repo");
  const logsDir = path.join(root, "logs");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }),
    "2026-12-03 10:00",
  );
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { repo, logsDir, db, pid: project.id, bus, events };
}

type Snapshot = { prompt: string; resumeSessionId: string | undefined; resumePrompt: string | undefined };

/**
 * Заглушка движка: на каждый заход снимок полученного job и поток из `streams` по номеру захода.
 * Функция-поток получает job (для onSession) и может ждать сигнала.
 */
function stubAdapter(
  streams: Array<(job: EngineJob) => AsyncIterable<EngineEvent>>,
  resume: boolean | undefined,
): { adapter: EngineAdapter; jobs: Snapshot[] } {
  const jobs: Snapshot[] = [];
  const adapter: EngineAdapter = {
    name: "stub",
    ...(resume !== undefined ? { resume } : {}),
    run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push({ prompt: job.prompt, resumeSessionId: job.resumeSessionId, resumePrompt: job.resumePrompt });
      const s = streams[jobs.length - 1];
      if (!s) throw new Error(`лишний заход №${jobs.length}`);
      return s(job);
    },
  };
  return { adapter, jobs };
}

const usage = (cost: number, turns = 1): EngineEvent => ({
  type: "usage",
  status: "ok",
  turns,
  input: 10,
  output: 20,
  cache_read: 0,
  cache_write: 0,
  cost_usd: cost,
  model: "m",
});

function spec(s: ReturnType<typeof setup>, adapter: EngineAdapter, extra: Partial<LeadRunSpec> = {}): LeadRunSpec {
  return {
    project_id: s.pid,
    adapter,
    engine: "stub",
    agent: "lead",
    cwd: s.repo,
    prompt: "ПОЛНОЕ задание",
    maxTurns: 5,
    mainBranch: "main",
    signal: new AbortController().signal,
    resumeSessionId: "sess-old",
    resumePrompt: "короткое сообщение",
    ...extra,
  };
}

test("продолжение: job получает resumeSessionId/resumePrompt, resumed true, сессия в runs, onEvent видит step и text", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stubAdapter(
    [
      async function* (job) {
        job.onSession?.("sess-new");
        yield { type: "step", tool: "Read", text: "a.ts" };
        yield { type: "text", text: "ответ" };
        yield usage(0.1);
        yield { type: "end", exit_code: 0 };
      },
    ],
    true,
  );
  const seen: EngineEvent[] = [];
  const sessions: string[] = [];
  const res = await runLead(
    { db: s.db, bus: s.bus },
    spec(s, adapter, { onEvent: (ev) => seen.push(ev), onSession: (id) => sessions.push(id) }),
  );
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], { prompt: "ПОЛНОЕ задание", resumeSessionId: "sess-old", resumePrompt: "короткое сообщение" });
  assert.equal(res.outcome, "ok");
  assert.equal(res.resumed, true);
  assert.equal(res.sessionId, "sess-new");
  assert.equal(res.lastText, "ответ");
  assert.deepEqual(sessions, ["sess-new"]);
  assert.equal(getRun(s.db, res.run.id)!.engine_session_id, "sess-new");
  assert.deepEqual(
    seen.map((e) => e.type),
    ["step", "text", "usage", "end"],
  );
});

test("ошибки колбэков onEvent и onSession запуск не роняют", async (t) => {
  const s = setup(t);
  const { adapter } = stubAdapter(
    [
      async function* (job) {
        job.onSession?.("sess-x");
        yield { type: "text", text: "ок" };
        yield usage(0.1);
        yield { type: "end", exit_code: 0 };
      },
    ],
    true,
  );
  const res = await runLead(
    { db: s.db, bus: s.bus },
    spec(s, adapter, {
      onEvent: () => {
        throw new Error("колбэк событий");
      },
      onSession: () => {
        throw new Error("колбэк сессии");
      },
    }),
  );
  assert.equal(res.outcome, "ok");
  assert.equal(res.lastText, "ок");
  assert.equal(getRun(s.db, res.run.id)!.engine_session_id, "sess-x");
});

test("адаптер без resume получает полный prompt без полей продолжения", async (t) => {
  const s = setup(t);
  for (const flag of [undefined, false]) {
    const { adapter, jobs } = stubAdapter(
      [
        async function* () {
          yield { type: "text", text: "полный" };
          yield usage(0.1);
          yield { type: "end", exit_code: 0 };
        },
      ],
      flag,
    );
    const res = await runLead({ db: s.db, bus: s.bus }, spec(s, adapter));
    assert.deepEqual(jobs, [{ prompt: "ПОЛНОЕ задание", resumeSessionId: undefined, resumePrompt: undefined }]);
    assert.equal(res.outcome, "ok");
    assert.equal(res.resumed, false);
    assert.equal(res.sessionId, undefined);
  }
});

test("без resumePrompt продолжения нет, даже если движок умеет", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stubAdapter(
    [
      async function* () {
        yield { type: "text", text: "полный" };
        yield usage(0.1);
        yield { type: "end", exit_code: 0 };
      },
    ],
    true,
  );
  const res = await runLead({ db: s.db, bus: s.bus }, spec(s, adapter, { resumePrompt: undefined }));
  assert.deepEqual(jobs, [{ prompt: "ПОЛНОЕ задание", resumeSessionId: undefined, resumePrompt: undefined }]);
  assert.equal(res.resumed, false);
});

test("отказ по сессии → второй заход полным prompt, одна строка runs, один run.started, расход сложен", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stubAdapter(
    [
      async function* () {
        yield usage(0.1, 1);
        yield { type: "end", exit_code: 1, error: "No conversation found with session ID sess-old" };
      },
      async function* (job) {
        job.onSession?.("sess-fresh");
        yield { type: "text", text: "заново" };
        yield usage(0.2, 3);
        yield { type: "end", exit_code: 0 };
      },
    ],
    true,
  );
  const seen: EngineEvent[] = [];
  const res = await runLead({ db: s.db, bus: s.bus, logsDir: s.logsDir }, spec(s, adapter, { onEvent: (ev) => seen.push(ev) }));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0]!.resumeSessionId, "sess-old");
  assert.deepEqual(jobs[1], { prompt: "ПОЛНОЕ задание", resumeSessionId: undefined, resumePrompt: undefined });
  assert.equal(res.outcome, "ok");
  assert.equal(res.resumed, false);
  assert.equal(res.sessionId, "sess-fresh");
  assert.equal(res.endError, "");
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 1);
  assert.equal(s.events.filter((e) => e.type === "run.started").length, 1);
  assert.equal(s.events.filter((e) => e.type === "run.finished").length, 1);
  // отказ первого захода не виден ни колбэку, ни шине
  assert.deepEqual(
    seen.map((e) => e.type),
    ["text", "usage", "end"],
  );
  // расход: 0.1 + 0.2 (не точно в float — сумма, а не одно из слагаемых), ходы 1 + 3
  const u = getUsage(s.db, res.run.id)!;
  assert.equal(u.turns, 4);
  assert.equal(u.input, 20);
  assert.ok(Math.abs(u.cost_usd - 0.3) < 1e-9);
  const log = fs.readFileSync(runLogPath(s.logsDir, res.run.id), "utf8");
  assert.match(log, /сессия sess-old не продолжена, запуск заново полным заданием/);
});

test("отказ по сессии после первой работы модели — без второго захода", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stubAdapter(
    [
      async function* () {
        yield { type: "text", text: "начал" };
        yield { type: "end", exit_code: 1, error: "session expired" };
      },
    ],
    true,
  );
  const res = await runLead({ db: s.db, bus: s.bus }, spec(s, adapter));
  assert.equal(jobs.length, 1);
  assert.equal(res.outcome, "failed");
  assert.equal(res.resumed, true);
  assert.equal(res.endError, "session expired");
});

test("ошибка не про сессию → без второго захода, отложенный расход записан", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stubAdapter(
    [
      async function* () {
        yield usage(0.05, 2);
        yield { type: "end", exit_code: 2, error: "rate limit" };
      },
    ],
    true,
  );
  const res = await runLead({ db: s.db, bus: s.bus }, spec(s, adapter));
  assert.equal(jobs.length, 1);
  assert.equal(res.outcome, "failed");
  assert.equal(res.resumed, true);
  assert.equal(res.endError, "rate limit");
  assert.equal(res.exitCode, 2);
  assert.equal(getUsage(s.db, res.run.id)?.turns, 2);
});

test("продолжение кончилось без end — отложенный расход не теряется", async (t) => {
  const s = setup(t);
  const { adapter, jobs } = stubAdapter(
    [
      async function* () {
        yield usage(0.07, 2);
      },
    ],
    true,
  );
  const res = await runLead({ db: s.db, bus: s.bus }, spec(s, adapter));
  assert.equal(jobs.length, 1);
  assert.equal(res.outcome, "failed");
  assert.match(res.endError, /без end/);
  assert.equal(getUsage(s.db, res.run.id)?.cost_usd, 0.07);
});

test("отмена во время продолжения → stopped без второго захода", async (t) => {
  const s = setup(t);
  const ctrl = new AbortController();
  const { adapter, jobs } = stubAdapter(
    [
      async function* () {
        ctrl.abort();
        yield { type: "end", exit_code: 1, error: "session aborted" };
      },
    ],
    true,
  );
  const res = await runLead({ db: s.db, bus: s.bus }, spec(s, adapter, { signal: ctrl.signal }));
  assert.equal(jobs.length, 1);
  assert.equal(res.outcome, "stopped");
  assert.equal(res.run.status, "stopped");
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 1);
});
