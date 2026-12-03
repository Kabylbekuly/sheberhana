import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, engineProvider } from "@sheberhana/shared";
import type { Agent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { getTask } from "../src/db/tasks.ts";
import { listRuns, runningRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";
import { createPool } from "../src/runner/pool.ts";

async function mkRepo(root: string, name: string): Promise<string> {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, extra: { review?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pool-agent-")));
  const db = openDb(":memory:");
  const mkProject = async (name: string, review: boolean) =>
    insertProject(
      db,
      CreateProjectSchema.parse({ name, path: await mkRepo(root, name), check: "! grep -q bad shared.txt", review }),
      "2026-11-25 10:00",
    ).id;
  const pid = await mkProject("demo", extra.review ?? false);
  const pid2 = await mkProject("other", false);
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const mergeQueue = createMergeQueue({ db, board });
  const fake = createFakeAdapter({ delayMs: 10 });
  const pool = createPool({ db, board, bus, mergeQueue, engines: { fake, claude: fake, "claude-api": fake }, pollMs: 20 });
  t.after(async () => {
    await pool.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mk = (id: string, p = pid) => board.create(p, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const agent = (a: Partial<Omit<Agent, "id">> & { name: string }): Agent =>
    insertAgent(db, { role: "worker", engine: "fake", allowed_commands: [], ...a });
  const model = (model_id: string, connection: "cli" | "api_key" = "cli", provider = "fake") =>
    insertModel(db, {
      provider,
      model_id,
      connection,
      price_input: 0,
      price_output: 0,
      price_cache_read: 0,
      price_cache_write: 0,
    });
  return { db, pid, pid2, board, pool, mk, agent, model };
}

async function until(cond: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function rejects(p: Promise<unknown>, code: string, re?: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof BoardError, String(e));
    assert.equal(e.code, code);
    if (re) assert.match(e.message, re);
    return true;
  });
}

test("агент берёт задачу: owner и agent_id в запуске", async (t) => {
  const s = await setup(t);
  s.model("m1");
  const a = s.agent({ name: "alice", model: "m1" });
  s.mk("SPR-1-A-ONE");
  const r = await s.pool.startAgent(s.pid, { agent_id: a.id });
  assert.deepEqual(r.started, ["alice"]);
  assert.equal(r.warning, undefined);
  await until(() => getTask(s.db, s.pid, "SPR-1-A-ONE")!.status === "done");
  await until(() => runningRuns(s.db, s.pid).length === 0);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.owner, "alice");
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.agent, "alice");
  assert.equal(runs[0]!.agent_id, a.id);
});

test("list отдаёт agent_id и role; stop по имени останавливает агента", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "alice" });
  s.mk("SPR-1-A-SLOW");
  s.mk("SPR-1-B-SLOW");
  await s.pool.startAgent(s.pid, { agent_id: a.id });
  await s.pool.start(s.pid, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 2);
  const list = s.pool.list(s.pid);
  const al = list.find((r) => r.name === "alice")!;
  assert.equal(al.agent_id, a.id);
  assert.equal(al.role, "worker");
  const dev = list.find((r) => r.name === "dev-1")!;
  assert.equal(dev.agent_id, undefined);
  assert.equal(dev.role, undefined);

  assert.deepEqual(await s.pool.stop(s.pid, "alice"), ["alice"]);
  const after = s.pool.list(s.pid);
  assert.equal(after.find((r) => r.name === "alice")!.alive, false);
  assert.equal(after.find((r) => r.name === "dev-1")!.alive, true);
  // после остановки агента можно запустить снова
  assert.deepEqual((await s.pool.startAgent(s.pid, { agent_id: a.id })).started, ["alice"]);
});

test("второй запуск того же агента — conflict, и в другом проекте", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "alice" });
  s.mk("SPR-1-A-SLOW");
  await s.pool.startAgent(s.pid, { agent_id: a.id });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  await rejects(s.pool.startAgent(s.pid, { agent_id: a.id }), "conflict");
  await rejects(s.pool.startAgent(s.pid2, { agent_id: a.id }), "conflict");
  assert.equal(s.pool.list(s.pid2).length, 0);
});

test("имя агента занято живым исполнителем проекта — conflict", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-A-SLOW");
  await s.pool.start(s.pid, { count: 1 });
  await until(() => runningRuns(s.db, s.pid).length === 1);
  const a = s.agent({ name: "dev-1" });
  await rejects(s.pool.startAgent(s.pid, { agent_id: a.id }), "conflict", /dev-1/);
});

test("отказы: нет проекта/агента, lead, проверяющий без проверки, движок, модель, ключ API", async (t) => {
  const s = await setup(t);
  const w = s.agent({ name: "w" });
  await rejects(s.pool.startAgent(999, { agent_id: w.id }), "not_found");
  await rejects(s.pool.startAgent(s.pid, { agent_id: 999 }), "not_found");
  const lead = s.agent({ name: "boss", role: "lead" });
  await rejects(s.pool.startAgent(s.pid, { agent_id: lead.id }), "bad_request", /lead пока не запускается/);
  const rev = s.agent({ name: "rev", role: "reviewer" });
  await rejects(s.pool.startAgent(s.pid, { agent_id: rev.id }), "bad_request", /Проверка/);
  const noEngine = s.agent({ name: "gem", engine: "gemini" });
  await rejects(s.pool.startAgent(s.pid, { agent_id: noEngine.id }), "bad_request", /gemini/);
  const noModel = s.agent({ name: "nm", model: "missing" });
  await rejects(s.pool.startAgent(s.pid, { agent_id: noModel.id }), "bad_request", /missing/);
  s.model("keyed", "api_key");
  const keyed = s.agent({ name: "keyed", model: "keyed" });
  await rejects(s.pool.startAgent(s.pid, { agent_id: keyed.id }), "bad_request", /модель keyed — по ключу API: только на движке claude-api/);
  assert.equal(s.pool.list(s.pid).length, 0);
});

test("агент claude-api с моделью подписки не запускается; с api_key-моделью — запускается", async (t) => {
  const s = await setup(t);
  s.model("claude-sub", "cli", engineProvider("claude-api"));
  s.model("claude-keyed", "api_key", engineProvider("claude-api"));
  s.mk("SPR-1-A-ONE");
  const sub = s.agent({ name: "sub", engine: "claude-api", model: "claude-sub" });
  await rejects(
    s.pool.startAgent(s.pid, { agent_id: sub.id }),
    "bad_request",
    /модель claude-sub — по подписке: на движке claude-api \(по ключу API\) не запускается/,
  );
  assert.equal(s.pool.list(s.pid).length, 0);
  assert.equal(listRuns(s.db, { projectId: s.pid }).length, 0);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")!.status, "new");

  // тот же движок с api_key-моделью стартует — отказ выше именно из-за способа подключения
  const keyed = s.agent({ name: "keyed", engine: "claude-api", model: "claude-keyed" });
  assert.deepEqual((await s.pool.startAgent(s.pid, { agent_id: keyed.id })).started, ["keyed"]);
  await until(() => getTask(s.db, s.pid, "SPR-1-A-ONE")!.status === "done");
  await until(() => runningRuns(s.db, s.pid).length === 0);
});

test("проверяющий при включённой проверке запускается; предупреждение — для одного исполнителя", async (t) => {
  const s = await setup(t, { review: true });
  const w = s.agent({ name: "alice" });
  const rev = s.agent({ name: "rev", role: "reviewer" });
  const r1 = await s.pool.startAgent(s.pid, { agent_id: w.id });
  assert.ok(r1.warning?.startsWith("Внимание: проверка включена, а исполнитель один"), r1.warning);
  const r2 = await s.pool.startAgent(s.pid, { agent_id: rev.id });
  assert.deepEqual(r2.started, ["rev"]);
  assert.equal(r2.warning, undefined);
  assert.equal(s.pool.list(s.pid).find((r) => r.name === "rev")!.role, "reviewer");
});

test("параллельно с безымянными: имена не пересекаются", async (t) => {
  const s = await setup(t);
  const a = s.agent({ name: "dev-2" });
  for (const id of ["A", "B", "C", "D"]) s.mk(`SPR-1-${id}-SLOW`);
  await s.pool.start(s.pid, { count: 1 });
  await s.pool.startAgent(s.pid, { agent_id: a.id });
  await until(() => runningRuns(s.db, s.pid).length === 2);
  const r = await s.pool.start(s.pid, { count: 2 });
  assert.deepEqual(r.started, ["dev-3", "dev-4"]);
  const names = s.pool.list(s.pid).map((x) => x.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names.sort(), ["dev-1", "dev-2", "dev-3", "dev-4"]);
});
