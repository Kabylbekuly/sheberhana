import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { listRuns } from "../src/db/runs.ts";
import { getLimitHit, setLimitHit } from "../src/db/quota.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { configurePlanUsage, refreshPlanUsage } from "../src/quota/plan-cache.ts";
import { resolveAccount } from "../src/runner/account-retry.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

// Обход аккаунтов при отказе (SPR-81-SERVER-RETRY_ACCOUNT): реальный цикл исполнителя, движок — подмена, аккаунты — из конфигурации.

const START = "2000-01-01 00:00:00";
const week = (pct: number) => `Current week (all models): ${pct}% used · resets Dec 30, 2099 at 5pm (UTC)`;
const inHours = (h: number) => Math.floor(Date.now() / 1000) + h * 3600;
const LIMIT = () => `Claude AI usage limit reached|${inHours(2)}`;

/** Движок: аккаунты из `bad` отказывают лимитом (а при `auth` — слетевшим входом), остальные работают как fake. */
function accountsAdapter(bad: string[], seen: Array<{ task: string; account: string; resume: boolean; live: number }> = [], extra?: (job: EngineJob) => void): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 10 });
  const live = new Map<string, number>();
  return {
    name: "claude",
    async *run(job: EngineJob) {
      const account = job.accountId ?? "default";
      const n = (live.get(job.taskId ?? "") ?? 0) + 1;
      live.set(job.taskId ?? "", n);
      try {
        seen.push({ task: job.taskId ?? "", account, resume: job.resumeSessionId !== undefined, live: n });
        extra?.(job);
        if (job.taskId !== null && bad.includes(account)) {
          yield { type: "usage", status: "error", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
          yield { type: "end", exit_code: 1, error: LIMIT() };
          return;
        }
        yield* fake.run(job);
      } finally {
        live.set(job.taskId ?? "", (live.get(job.taskId ?? "") ?? 1) - 1);
      }
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }, accounts: string[] = ["b"]) {
  configurePlanUsage({
    claude: async () => week(10),
    accounts: () => accounts.map((id) => ({ engine: "claude" as const, account_id: id, label: id, claude: async () => week(10) })),
  });
  await refreshPlanUsage();
  t.after(() => configurePlanUsage({}));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-acc-retry-")));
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
    db, board, bus, projectId: pid, name: "w1", engine: "claude", engines: { claude: accountsAdapter([]) }, review: false, budget: {}, runStart: START,
    pollMs: 20, signal: new AbortController().signal, peers: () => [], setIdle: () => {}, log: (l) => lines.push(l), ...extra,
  });
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  const runs = () => listRuns(db, { projectId: pid }).sort((a, b) => a.id - b.id);
  return { db, pid, board, mk, lines, opts, texts, runs };
}

test("A отказал, B завершил ту же задачу: без откладывания, движок и модель те же, отказ — за A, расход обоих запусков", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const seen: Parameters<typeof accountsAdapter>[1] = [];
  const r = await runWorker(s.opts({ engines: { claude: accountsAdapter(["default"], seen) } }));
  assert.equal(r.reason, "задач больше нет, выхожу");
  const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
  assert.notEqual(task.status, "new");
  assert.equal(task.engine ?? "claude", "claude");
  const runs = s.runs().filter((x) => x.task_id === "SPR-1-A-ONE");
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((x) => x.account_id ?? "default"), ["default", "b"]);
  assert.deepEqual(runs.map((x) => x.engine), ["claude", "claude"]);
  assert.deepEqual(seen.filter((x) => x.task).map((x) => x.account), ["default", "b"]);
  assert.ok(seen.every((x) => !x.resume), "на новом аккаунте полное задание, чужая сессия не передаётся");
  assert.ok(seen.every((x) => x.live === 1), "две живые попытки одной задачи не бывает");
  assert.ok(getLimitHit(s.db, "claude"), "отказ записан за default");
  assert.equal(getLimitHit(s.db, "claude")!.run_id, runs[0]!.id);
  assert.equal(getLimitHit(s.db, "claude", "b"), undefined, "соседний аккаунт не заражён");
  const t1 = s.texts("SPR-1-A-ONE");
  assert.equal(t1.filter((x) => x.includes("продолжаю на аккаунте b")).length, 1, t1.join("\n"));
  assert.ok(t1.some((x) => x.includes(`прошлый запуск #${runs[0]!.id}`)));
  assert.equal(t1.filter((x) => x.includes("расход запуска")).length, 2, "расход каждой попытки записан один раз");
  assert.ok(!t1.some((x) => x.includes("возвращена в new")), "задача не откладывалась");
});

test("A и B отказали: ровно две попытки, потом прежняя политика один раз (new и остановка), оба отказа записаны", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r = await runWorker(s.opts({ engines: { claude: accountsAdapter(["default", "b"]) } }));
  assert.ok(r.reason.startsWith("лимит движка:"), r.reason);
  assert.equal(s.runs().length, 2);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
  assert.ok(getLimitHit(s.db, "claude"));
  assert.ok(getLimitHit(s.db, "claude", "b"));
  assert.equal(getLimitHit(s.db, "claude", "b")!.run_id, s.runs()[1]!.id);
  const t1 = s.texts("SPR-1-A-ONE");
  assert.equal(t1.filter((x) => x.includes("возвращена в new: лимит движка")).length, 1, t1.join("\n"));
  assert.equal(t1.filter((x) => x.includes("расход запуска")).length, 2);
});

test("слетевший вход A — тоже отказ аккаунта: B берёт задачу, отказ входа записан за A, а не за B", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const fake = createFakeAdapter({ delayMs: 10 });
  const adapter: EngineAdapter = {
    name: "claude",
    async *run(job) {
      if (job.taskId !== null && (job.accountId ?? "default") === "default") {
        yield { type: "end", exit_code: 1, error: "Invalid API key · Please run /login" };
        return;
      }
      yield* fake.run(job);
    },
  };
  await runWorker(s.opts({ engines: { claude: adapter } }));
  assert.deepEqual(s.runs().map((x) => x.account_id ?? "default"), ["default", "b"]);
  assert.equal(getLimitHit(s.db, "claude")?.kind, "auth");
  assert.equal(getLimitHit(s.db, "claude", "b"), undefined);
  assert.notEqual(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
});

test("два исполнителя одновременно: отказ A виден обоим, каждая задача закрыта на B, живой попытки по задаче одна", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  s.mk("SPR-1-B-TWO");
  const seen: Parameters<typeof accountsAdapter>[1] = [];
  const engines = { claude: accountsAdapter(["default"], seen) };
  const [r1, r2] = await Promise.all([
    runWorker(s.opts({ name: "w1", engines, peers: () => [{ name: "w2", alive: true, idle: false }] })),
    runWorker(s.opts({ name: "w2", engines, peers: () => [{ name: "w1", alive: true, idle: false }] })),
  ]);
  assert.ok(!r1.reason.startsWith("ОШИБКА") && !r2.reason.startsWith("ОШИБКА"), `${r1.reason} | ${r2.reason}`);
  for (const id of ["SPR-1-A-ONE", "SPR-1-B-TWO"]) {
    assert.notEqual(getTask(s.db, s.pid, id)!.status, "new", id);
    const mine = s.runs().filter((x) => x.task_id === id);
    assert.equal(mine.at(-1)!.account_id, "b", id);
    assert.ok(mine.length <= 2, `${id}: ${mine.length}`);
  }
  assert.ok(seen.every((x) => x.live === 1));
  assert.ok(getLimitHit(s.db, "claude"));
  assert.equal(getLimitHit(s.db, "claude", "b"), undefined);
  assert.ok(s.runs().filter((x) => x.account_id === "b").length === 2, "обе задачи дошли до B без лишних запусков");
});

test("проверяющий: A отказал — проверку ведёт B, задача одобрена", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const r1 = await runWorker(s.opts({ review: true, engines: { claude: accountsAdapter([]) } }));
  assert.ok(r1.reason.startsWith("на проверке ждут"), r1.reason);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "review");
  const before = s.runs().length;
  const r2 = await runWorker(s.opts({ review: true, name: "w2", engines: { claude: accountsAdapter(["default"]) } }));
  assert.ok(!r2.reason.startsWith("лимит движка"), r2.reason);
  const rev = s.runs().slice(before).filter((x) => x.role === "reviewer");
  assert.deepEqual(rev.map((x) => x.account_id ?? "default"), ["default", "b"]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "done");
  assert.equal(getLimitHit(s.db, "claude", "b"), undefined);
});

test("отмена владельцем во время запуска A: на B повтора нет, задача освобождена", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const ac = new AbortController();
  const adapter = accountsAdapter(["default"], [], () => ac.abort());
  await runWorker(s.opts({ signal: ac.signal, engines: { claude: adapter } })).catch(() => {});
  assert.equal(s.runs().length, 1);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");
  assert.ok(!s.texts("SPR-1-A-ONE").some((x) => x.includes("продолжаю на аккаунте")));
});

test("задачу закрыл или снял владелец, пока A отказывал: B не запускается", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-ONE");
  const adapter = accountsAdapter(["default"], [], (job) => {
    if (job.taskId) s.board.hold(s.pid, job.taskId, "владелец снял", "owner");
  });
  await runWorker(s.opts({ engines: { claude: adapter } })).catch(() => {});
  assert.equal(s.runs().filter((x) => x.task_id === "SPR-1-A-ONE").length, 1);
  assert.ok(!s.runs().some((x) => x.account_id === "b"));
});

test("resolveAccount: испробованные пропускаются, отказ чужого аккаунта не мешает, после сброса лимита аккаунт снова доступен", async (t) => {
  const s = await setup(t);
  const te = { engine: "claude", model: "sonnet", maxTurns: 80 };
  const hit = (account_id: string | undefined, until: string) =>
    setLimitHit(s.db, { engine: "claude", ...(account_id ? { account_id } : {}), text: "лимит", time: nowSecond(), until, until_known: true, project_id: s.pid, task_id: null, run_id: null, agent: "a" });
  assert.deepEqual(resolveAccount(s.db, te), te, "default свободен — запуск без поля аккаунта");
  assert.deepEqual(resolveAccount(s.db, te, new Set(["default"])), { ...te, accountId: "b" });
  assert.equal(resolveAccount(s.db, te, new Set(["default", "b"])), null);
  hit(undefined, nowSecond(new Date(Date.now() + 3_600_000)));
  assert.deepEqual(resolveAccount(s.db, te), { ...te, accountId: "b" }, "default в отказе — B");
  hit("b", nowSecond(new Date(Date.now() + 3_600_000)));
  assert.deepEqual(resolveAccount(s.db, te), te, "свободных нет, обхода нет — прежний запуск на default");
  assert.equal(resolveAccount(s.db, te, new Set(["x"])), null, "в обходе свободных нет — null");
  hit(undefined, nowSecond(new Date(Date.now() - 60_000)));
  assert.deepEqual(resolveAccount(s.db, te), te, "лимит default сброшен — доступен снова");
});
