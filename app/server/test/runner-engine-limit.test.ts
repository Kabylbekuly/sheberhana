import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { buildQuota, getLimitHit, setEngineLimits } from "../src/db/quota.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const START = "2000-01-01 00:00:00";

const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "error",
  turns: 1,
  input: 10,
  output: 5,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "claude-x",
};

function claudeAdapter(error: string): EngineAdapter {
  return {
    name: "claude",
    run: async function* () {
      yield USAGE;
      yield { type: "end", exit_code: 1, error };
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-limit-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt" }), "2026-11-25 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const lines: string[] = [];
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "claude",
    engines: { claude: claudeAdapter("x") },
    review: false,
    budget: {},
    runStart: START,
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  return { db, pid, board, mk, lines, opts, texts };
}

const inHours = (h: number) => Math.floor(Date.now() / 1000) + h * 3600;

test("отказ по лимиту: задача в new, отказ записан, исполнитель остановлен", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-B-TWO");
  const unix = inHours(2);
  const r = await runWorker(s.opts({ engines: { claude: claudeAdapter(`Claude AI usage limit reached|${unix}`) } }));
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
  const one = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(one.status, "new");
  assert.ok(!one.owner);
  assert.equal(getTask(s.db, s.pid, "SPR-1-B-TWO")!.status, "new");
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 1);
  assert.ok(s.texts("SPR-1-A-ONE").some((x) => x.startsWith("sheber · возвращена в new: лимит движка claude исчерпан до ")));

  const until = nowSecond(new Date(unix * 1000));
  const hit = getLimitHit(s.db, "claude")!;
  assert.equal(hit.until, until);
  assert.equal(hit.until_known, true);
  assert.equal(hit.project_id, s.pid);
  assert.equal(hit.task_id, "SPR-1-A-ONE");
  assert.equal(hit.run_id, listRuns(s.db, { projectId: s.pid })[0]!.id);
  assert.equal(hit.agent, "w1");
});

test("лимит без времени: until = сейчас + window_hours, until_known false", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const before = Date.now();
  const r = await runWorker(s.opts({ engines: { claude: claudeAdapter("Claude usage limit reached") } }));
  assert.ok(r.reason.includes("(время сброса не распознано)"), r.reason);
  const hit = getLimitHit(s.db, "claude")!;
  assert.equal(hit.until_known, false);
  const diff = Date.parse(hit.until.replace(" ", "T")) - before;
  assert.ok(Math.abs(diff - 5 * 3600_000) < 60_000, `diff ${diff}`);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
});

test("лимит без времени учитывает заданный window_hours", async (t) => {
  const s = await setup(t);
  setEngineLimits(s.db, { engines: { claude: { window_hours: 3, window_tokens: null, window_usd: null, week_tokens: null, week_usd: null, week_start: { weekday: 1, time: "00:00" } } } });
  s.mk("SPR-1-A-ONE");
  const before = Date.now();
  await runWorker(s.opts({ engines: { claude: claudeAdapter("Claude usage limit reached") } }));
  const hit = getLimitHit(s.db, "claude")!;
  const diff = Date.parse(hit.until.replace(" ", "T")) - before;
  assert.ok(Math.abs(diff - 3 * 3600_000) < 60_000, `diff ${diff}`);
});

test("проверяющий получает отказ: задача остаётся в review без проверяющего", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r1 = await runWorker(s.opts({ review: true, engine: "fake", engines: { fake: createFakeAdapter({ delayMs: 10 }) } }));
  assert.ok(r1.reason.startsWith("на проверке ждут"), r1.reason);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");

  const r2 = await runWorker(
    s.opts({ review: true, name: "w2", engines: { claude: claudeAdapter(`Claude AI usage limit reached|${inHours(2)}`) } }),
  );
  assert.ok(r2.reason.startsWith("лимит движка:"), r2.reason);
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(task.status, "review");
  assert.ok(!task.reviewer);
  const hit = getLimitHit(s.db, "claude")!;
  assert.equal(hit.task_id, "SPR-1-A-ONE");
  assert.equal(hit.agent, "w2");
});

test("обычная ошибка движка — не лимит: прежнее поведение (hold)", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts({ engines: { claude: claudeAdapter("claude завершился с кодом 1") } }));
  assert.ok(!r.reason.startsWith("лимит движка"), r.reason);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "hold");
  assert.equal(getLimitHit(s.db, "claude"), undefined);
});

test("снимок лимита из потока движка сохраняется с запуском, квота берёт процент и сброс из него", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const resets = nowSecond(new Date(inHours(48) * 1000));
  const adapter: EngineAdapter = {
    name: "claude",
    run: async function* (job) {
      job.onLimit?.([{ window: "seven_day", utilization: 0.42, resets_at: resets }]);
      yield USAGE;
      yield { type: "end", exit_code: 1, error: "x" };
    },
  };
  await runWorker(s.opts({ engines: { claude: adapter } }));
  const runId = listRuns(s.db, { projectId: s.pid })[0]!.id;
  const rows = s.db.prepare("SELECT engine, window, utilization, resets_at, run_id FROM limit_snapshots").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { engine: "claude", window: "seven_day", utilization: 0.42, resets_at: resets, run_id: runId },
  ]);
  const week = buildQuota(s.db).engines.find((e) => e.engine === "claude")!.week;
  assert.equal(week.source, "engine");
  assert.equal(week.resets_at, resets);
  assert.ok(Math.abs((week.used_pct ?? -1) - 42) < 1e-9);
  assert.ok(Math.abs((week.left_pct ?? -1) - 58) < 1e-9);
});
