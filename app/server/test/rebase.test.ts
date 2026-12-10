import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { listRuns } from "../src/db/runs.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { git, gitOk } from "../src/git/exec.ts";
import { branchExists, ensureTaskWorktree, headSha, taskWorktree } from "../src/git/worktree.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { RESOLVE_AGENT, RESOLVE_MAX_TURNS, createConflictResolver, resolvePrompt } from "../src/runner/rebase.ts";

const T0 = "2026-11-29 10:00";

const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 3,
  input: 10,
  output: 5,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.12,
  model: "fake-1",
};

function sh(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve) => execFile("git", args, { cwd }, () => resolve()));
}

/** Поддельный движок: do — что он делает в рабочей копии; jobs — полученные задания. */
function fakeEngine(act: (job: EngineJob) => Promise<void>): EngineAdapter & { jobs: EngineJob[] } {
  const jobs: EngineJob[] = [];
  return {
    name: "fake",
    jobs,
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      await act(job);
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

/** Разрешает: обе стороны в файле, add, commit слияния. */
const resolves = fakeEngine(async (job) => {
  fs.writeFileSync(path.join(job.cwd, "shared.txt"), "one\ntwo\n");
  await sh(job.cwd, ["add", "shared.txt"]);
  await sh(job.cwd, ["commit", "-q", "--no-edit"]);
});

/** Коммитит как есть — с маркерами. */
const leavesMarkers = fakeEngine(async (job) => {
  await sh(job.cwd, ["commit", "-q", "-a", "--no-edit"]);
});

/** Ничего не делает. */
const idle = fakeEngine(async () => {});

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-rebase-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "base\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  return repo;
}

async function taskCommit(repo: string, id: string, file: string, content: string): Promise<void> {
  const r = await ensureTaskWorktree(repo, id);
  fs.writeFileSync(path.join(r.path, file), content);
  await gitOk(r.path, ["add", "."]);
  await gitOk(r.path, ["commit", "-q", "-m", "work " + id]);
}

async function setup(t: { after: (fn: () => void) => void }, engine: EngineAdapter | null, timeoutMs?: number) {
  const repo = await makeRepo(t);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), T0);
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => T0 });
  const resolver = engine
    ? createConflictResolver({ db, board, bus, engines: { fake: engine }, ...(timeoutMs ? { timeoutMs } : {}) })
    : undefined;
  const queue = createMergeQueue({ db, board, ...(resolver ? { resolver } : {}) });
  const pid = p.id;
  const toDone = async (id: string, extra: Record<string, unknown> = {}) => {
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: [`src/${id}.ts`], ...extra }));
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
  };
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  // две задачи правят одну строку: первая влита, вторая конфликтует
  await taskCommit(repo, "SPR-1-X-T1", "shared.txt", "one\n");
  await taskCommit(repo, "SPR-1-X-T2", "shared.txt", "two\n");
  await toDone("SPR-1-X-T1");
  await toDone("SPR-1-X-T2");
  return { repo, db, pid, board, queue, toDone, texts };
}

test("конфликт → агент разрешает → задача влита без возврата", async (t) => {
  resolves.jobs.length = 0;
  const s = await setup(t, resolves);
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => [r.id, r.result]), [["SPR-1-X-T1", "merged"], ["SPR-1-X-T2", "merged"]]);

  const t2 = getTask(s.db, s.pid, "SPR-1-X-T2")!;
  assert.equal(t2.status, "done");
  assert.ok(t2.merged);
  assert.equal(fs.readFileSync(path.join(s.repo, "shared.txt"), "utf8"), "one\ntwo\n");
  assert.ok(!(await branchExists(s.repo, "task/SPR-1-X-T2")));

  const texts = s.texts("SPR-1-X-T2");
  assert.ok(!texts.some((x) => x.includes("СЛИЯНИЕ НЕ ПРОШЛО")), texts.join("\n"));
  assert.ok(texts.some((x) => /^sheber · конфликт в 1 файле — решён агентом за \S+ мин, \$0\.12$/.test(x)), texts.join("\n"));
  assert.ok(texts.some((x) => x.startsWith(`${RESOLVE_AGENT} · расход разрешения конфликта:`)));

  // один короткий запуск: потолок ходов, рабочая копия задачи, конфликтный файл в задании
  assert.equal(resolves.jobs.length, 1);
  const job = resolves.jobs[0]!;
  assert.equal(job.maxTurns, RESOLVE_MAX_TURNS);
  assert.equal(job.cwd, taskWorktree(s.repo, "SPR-1-X-T2"));
  assert.match(job.prompt, /- shared\.txt/);
  assert.equal((await job.session.done()).ok, false, "закрывать задачу агенту разрешения нельзя");

  const runs = listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-X-T2" });
  assert.deepEqual(runs.map((r) => [r.agent, r.status]), [[RESOLVE_AGENT, "ok"]]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T2")!.cost, 0.12);
});

test("рабочая копия удалена — создаётся заново от ветки и конфликт решается", async (t) => {
  const s = await setup(t, resolves);
  await gitOk(s.repo, ["worktree", "remove", "--force", taskWorktree(s.repo, "SPR-1-X-T2")]);
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => r.result), ["merged", "merged"]);
  assert.ok(s.texts("SPR-1-X-T2").some((x) => x.includes("рабочая копия задачи создана заново от ветки task/SPR-1-X-T2")));
});

test("агент оставил маркеры → обычный возврат, ветка откатана", async (t) => {
  const s = await setup(t, leavesMarkers);
  await s.queue.mergeOne(s.pid, "SPR-1-X-T1");
  const before = await headSha(taskWorktree(s.repo, "SPR-1-X-T2"));
  const main = await headSha(s.repo);

  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-T2");
  assert.equal(r.result, "bounced");
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T2")!.status, "new");
  assert.equal(await headSha(s.repo), main, "основная ветка не тронута");
  assert.equal(await headSha(taskWorktree(s.repo, "SPR-1-X-T2")), before, "ветка задачи вернулась к своему коммиту");
  assert.notEqual((await git(taskWorktree(s.repo, "SPR-1-X-T2"), ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code, 0);

  const texts = s.texts("SPR-1-X-T2");
  assert.match(texts.at(-2)!, /^sheber · конфликт агентом не решён: маркеры конфликта остались: shared\.txt$/);
  assert.match(texts.at(-1)!, /^sheber · СЛИЯНИЕ НЕ ПРОШЛО: конфликт с основной веткой/);
});

test("агент разрешил, но быстрая проверка упала → обычный возврат", async (t) => {
  const s = await setup(t, resolves);
  updateProject(s.db, s.pid, { check_fast: "false" });
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => r.result), ["merged", "bounced"]);
  const texts = s.texts("SPR-1-X-T2");
  assert.match(texts.at(-2)!, /конфликт агентом не решён: быстрая проверка после разрешения не прошла/);
  assert.match(texts.at(-1)!, /СЛИЯНИЕ НЕ ПРОШЛО/);
});

test("агент ничего не закоммитил → возврат; слияние в копии снято", async (t) => {
  const s = await setup(t, idle);
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => r.result), ["merged", "bounced"]);
  assert.match(s.texts("SPR-1-X-T2").at(-2)!, /конфликт агентом не решён: слияние не закоммичено/);
  const wt = taskWorktree(s.repo, "SPR-1-X-T2");
  assert.equal((await gitOk(wt, ["status", "--porcelain"])).stdout.trim(), "");
});

test("потолок времени: агент не уложился → возврат", async (t) => {
  const slow: EngineAdapter = {
    name: "fake",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      await new Promise<void>((resolve) => job.signal.addEventListener("abort", () => resolve(), { once: true }));
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  };
  const s = await setup(t, slow, 100);
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => r.result), ["merged", "bounced"]);
  assert.match(s.texts("SPR-1-X-T2").at(-2)!, /конфликт агентом не решён: агент не уложился/);
  const runs = listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-X-T2" });
  assert.equal(runs.at(-1)!.status, "stopped");
});

test("движка задачи нет → возврат без запуска", async (t) => {
  const s = await setup(t, resolves);
  s.board.update(s.pid, "SPR-1-X-T2", { engine: "codex" });
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => r.result), ["merged", "bounced"]);
  assert.match(s.texts("SPR-1-X-T2").at(-2)!, /конфликт агентом не решён: нет движка codex/);
});

test("без авторазрешения конфликт возвращает задачу, как раньше", async (t) => {
  const s = await setup(t, null);
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => r.result), ["merged", "bounced"]);
  assert.ok(!s.texts("SPR-1-X-T2").some((x) => x.includes("агентом")));
});

test("задание агента: файлы, основная ветка, проверка", () => {
  const p = resolvePrompt({ taskId: "SPR-1-X-T2", cwd: "/wt", mainBranch: "main", files: ["a.ts", "b.ts"], check: "npm test", taskFile: "/t.md" });
  assert.match(p, /git merge main/);
  assert.match(p, /- a\.ts\n- b\.ts/);
  assert.match(p, /npm test/);
  assert.match(p, /git commit --no-edit/);
});

test("сбой setup при пересоздании рабочей копии: движок не запущен, причина в отказе, копия убрана", async (t) => {
  resolves.jobs.length = 0;
  const s = await setup(t, resolves);
  await gitOk(s.repo, ["worktree", "remove", "--force", taskWorktree(s.repo, "SPR-1-X-T2")]);
  updateProject(s.db, s.pid, { setup: "echo 'composer: boom' >&2; exit 3" });
  const res = await s.queue.mergeAll(s.pid);
  assert.equal(resolves.jobs.length, 0, "движок не запускался");
  assert.equal(listRuns(s.db, { projectId: s.pid, taskId: "SPR-1-X-T2" }).length, 0);
  assert.equal(fs.existsSync(taskWorktree(s.repo, "SPR-1-X-T2")), false);
  assert.equal(res.find((r) => r.id === "SPR-1-X-T2")?.result, "bounced");
  assert.ok(s.texts("SPR-1-X-T2").some((x) => x.includes("не удалось подготовить рабочую копию: composer: boom")), s.texts("SPR-1-X-T2").join("\n"));
});
