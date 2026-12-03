import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Agent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { getLimitHit } from "../src/db/quota.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { detectEngineLimit } from "../src/engines/limit.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { pickAgent } from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

const now = new Date(2026, 10, 27, 10, 0, 0);

// ---------- распознавание текста ----------

test("codex: spend cap и другие тексты исчерпанного лимита", () => {
  const r = detectEngineLimit("codex", "You hit your spend cap set by the owner of your workspace", now);
  assert.ok(r);
  assert.equal(r.until, null);
  assert.ok(detectEngineLimit("codex", "ERROR: usage limit reached, try again later", now));
  assert.ok(detectEngineLimit("codex", "You exceeded your current quota", now));
  assert.ok(detectEngineLimit("antigravity", "Quota exceeded for this project", now));
  assert.ok(detectEngineLimit("claude", "Your credit balance is too low to access the API", now));
});

test("обычные ошибки codex — не лимит", () => {
  assert.equal(detectEngineLimit("codex", "rate limit, retry in 2s", now), null);
  assert.equal(detectEngineLimit("codex", "connection reset", now), null);
});

// ---------- выбор агента ----------

function cand(id: number, engine: string, model: string, limitUntil?: string): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role: "worker", engine, model, allowed_commands: [] };
  const c: PickCandidate = { agent, installed: true, role_key: "backend", role_title: "Бэкенд", tier: "mid" };
  if (limitUntil) c.limit_until = limitUntil;
  return c;
}

function input(over: Partial<PickInput>): PickInput {
  return {
    kind: "worker",
    task: { area: "SERVER", complexity: "normal" },
    project: { agent_pick: "rotate" },
    agents: [],
    ruled: { engine: "claude", level: "normal", base: "normal" },
    history: [],
    ...over,
  };
}

test("pickAgent: движок с лимитом пропускается, причина в журнале", () => {
  const r = pickAgent(input({ agents: [cand(1, "codex", "gpt-6", "2026-11-27 07:30:00"), cand(2, "claude", "sonnet")] }));
  assert.equal(r.agent?.agent.id, 2);
  assert.match(r.reason, /codex — лимит до 2026-11-27 07:30, пропущен/);
});

test("pickAgent: все движки с лимитом — без агента; закреплённый движок и правила сложности обходят лимит", () => {
  const codex = cand(1, "codex", "gpt-6", "2026-11-27 07:30:00");
  const claude = cand(2, "claude", "sonnet");
  const all = pickAgent(input({ agents: [codex] }));
  assert.equal(all.agent, null);
  assert.match(all.reason, /лимит/);
  const pinned = pickAgent(input({ agents: [codex, claude], task: { area: "SERVER", engine: "codex" } }));
  assert.equal(pinned.agent, null);
  assert.match(pinned.reason, /codex — лимит до/);
  const ruled = pickAgent(
    input({
      project: { agent_pick: "role" },
      agents: [codex, claude],
      ruled: { engine: "codex", model: "gpt-6", level: "normal", base: "normal" },
    }),
  );
  assert.equal(ruled.agent, null);
});

// ---------- исполнитель ----------

function codexCap(): EngineAdapter {
  return {
    name: "codex",
    run: async function* () {
      yield { type: "end", exit_code: 1, error: "You hit your spend cap set by the owner of your workspace" };
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-cap-")));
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
  const lines: string[] = [];
  const mk = (id: string, engine?: string) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], ...(engine ? { engine } : {}) }));
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus,
    projectId: pid,
    name: "w1",
    engine: "fake",
    engines: { codex: codexCap(), fake: createFakeAdapter({ delayMs: 10 }) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  return { db, pid, mk, lines, opts };
}

test("spend cap у codex: задача уходит по цепочке на другой движок, исполнитель берёт и следующую", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE", "codex");
  s.mk("SPR-1-B-TWO");
  const r = await runWorker(s.opts());
  assert.ok(getLimitHit(s.db, "codex"));
  const one = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.equal(one.engine, "fake");
  assert.notEqual(one.status, "new");
  assert.notEqual(getTask(s.db, s.pid, "SPR-1-B-TWO")!.status, "new");
  assert.equal(r.reason, "задач больше нет, выхожу");
  assert.ok(s.lines.some((l) => l.startsWith("SPR-1-A-ONE → new (повтор на fake ")), s.lines.join("\n"));
  assert.ok(!s.lines.some((l) => l.includes("беру другие задачи")));
  assert.equal(listRuns(s.db, { projectId: s.pid }).filter((x) => x.engine === "codex").length, 1);
});

test("spend cap у codex и другого движка нет: исполнитель отдаёт задачу и берёт другие", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE", "codex");
  const r = await runWorker(s.opts({ engines: { codex: codexCap() } }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.engine, "codex");
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
  assert.ok(s.lines.some((l) => l.includes("беру другие задачи")));
});

test("задача, закреплённая за движком с лимитом, остаётся в очереди", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE", "codex");
  // первый исполнитель видит только codex: лимит записан, задача отложена с закреплённым codex
  await runWorker(s.opts({ engines: { codex: codexCap() } }));
  const runs = listRuns(s.db, { projectId: s.pid }).length;
  const r = await runWorker(s.opts({ name: "w2" }));
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, runs);
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
});
