import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { withTx } from "../src/db/tx.ts";
import { getProject, insertProject, listProjects, updateProject } from "../src/db/projects.ts";
import {
  addEvent,
  getTask,
  getTaskDetail,
  insertTask,
  listEvents,
  listTasks,
  updateTask,
  updateTaskIf,
} from "../src/db/tasks.ts";
import { getAgentByName, insertAgent, insertModel, listAgents, listModels } from "../src/db/agents.ts";
import {
  finishRun,
  getUsage,
  insertRun,
  insertUsage,
  listRuns,
  runningRuns,
  usageSince,
  usageSummary,
} from "../src/db/runs.ts";

const T0 = "2026-11-25 10:00";

function setup(): { db: DatabaseSync; pid: number } {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0);
  return { db, pid: p.id };
}

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: "Заголовок",
    sprint: 3,
    area: "SERVER",
    priority: "P1",
    status: "new",
    branch: `task/${id}`,
    scope: ["a/b.ts", "c/d.ts"],
    depends_on: [],
    check: "npm test",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
    ...extra,
  };
}

function conflictCode(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return undefined;
}

test("withTx: коммит, откат и вложенный вызов", () => {
  const { db } = setup();
  withTx(db, () => {
    insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/a" }), T0);
  });
  assert.equal(listProjects(db).length, 2);
  assert.throws(() =>
    withTx(db, () => {
      insertProject(db, CreateProjectSchema.parse({ name: "b", path: "/b" }), T0);
      throw new Error("бум");
    }), /бум/);
  assert.equal(listProjects(db).length, 2);
  assert.equal(db.isTransaction, false);
  withTx(db, () => {
    withTx(db, () => insertProject(db, CreateProjectSchema.parse({ name: "c", path: "/c" }), T0));
    assert.equal(db.isTransaction, true);
  });
  assert.equal(listProjects(db).length, 3);
});

test("проекты: запись, чтение, булевы, массивы, check, конфликт path", () => {
  const { db } = setup();
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "x", path: "/x", check: "make test", conflict_zones: ["lock", "gen"], review: true }),
    T0,
  );
  assert.equal(p.check, "make test");
  assert.deepEqual(p.conflict_zones, ["lock", "gen"]);
  assert.equal(p.review, true);
  assert.equal(p.auto_merge, false);
  assert.deepEqual(getProject(db, p.id), p);
  assert.equal(getProject(db, 999), undefined);
  assert.equal(conflictCode(() => insertProject(db, CreateProjectSchema.parse({ name: "y", path: "/x" }), T0)), "conflict");
  const u = updateProject(db, p.id, { check: "", auto_merge: true, conflict_zones: [] });
  assert.equal(u?.check, "");
  assert.equal(u?.auto_merge, true);
  assert.deepEqual(u?.conflict_zones, []);
  assert.equal(u?.review, true);
  assert.equal(updateProject(db, 999, { name: "z" }), undefined);
  assert.equal(conflictCode(() => updateProject(db, p.id, { path: "/tmp/demo" })), "conflict");
});

test("задачи: запись, чтение, check/scope, необязательные поля, конфликт id", () => {
  const { db, pid } = setup();
  const t = insertTask(db, mkTask(pid, "SPR-3-SERVER-A", { max_turns: 5, engine: "claude" }), "# тело");
  assert.equal(t.check, "npm test");
  assert.deepEqual(t.scope, ["a/b.ts", "c/d.ts"]);
  assert.equal(t.max_turns, 5);
  assert.ok(!("owner" in t));
  assert.ok(!("model" in t));
  assert.deepEqual(getTask(db, pid, t.id), t);
  assert.equal(getTask(db, pid, "SPR-3-SERVER-NO"), undefined);
  assert.equal(conflictCode(() => insertTask(db, mkTask(pid, "SPR-3-SERVER-A"), "")), "conflict");
  const row = db.prepare("SELECT check_cmd, scope FROM tasks WHERE id = ?").get(t.id) as { check_cmd: string; scope: string };
  assert.equal(row.check_cmd, "npm test");
  assert.equal(row.scope, JSON.stringify(["a/b.ts", "c/d.ts"]));
});

test("listTasks: порядок по priority, id и фильтр по статусу", () => {
  const { db, pid } = setup();
  insertTask(db, mkTask(pid, "SPR-3-SERVER-B", { priority: "P2" }), "");
  insertTask(db, mkTask(pid, "SPR-3-SERVER-C", { priority: "P0", status: "work" }), "");
  insertTask(db, mkTask(pid, "SPR-3-SERVER-A", { priority: "P2" }), "");
  assert.deepEqual(listTasks(db, pid).map((t) => t.id), ["SPR-3-SERVER-C", "SPR-3-SERVER-A", "SPR-3-SERVER-B"]);
  assert.deepEqual(listTasks(db, pid, { status: ["work"] }).map((t) => t.id), ["SPR-3-SERVER-C"]);
  assert.deepEqual(listTasks(db, pid, { status: [] }), []);
  assert.deepEqual(listTasks(db, pid + 1), []);
});

test("updateTask: поля, пустая строка → NULL, body, массивы", () => {
  const { db, pid } = setup();
  const id = "SPR-3-SERVER-A";
  insertTask(db, mkTask(pid, id, { owner: "dev-1", hold_reason: "ждём", merged: "abc" }), "старое");
  const u = updateTask(db, pid, id, {
    owner: "",
    hold_reason: "",
    merged: "",
    status: "work",
    check: "make",
    scope: ["z"],
    depends_on: ["SPR-3-SERVER-B"],
    cost: 0.25,
    tokens: 10,
    body: "новое",
    updated: "2026-11-25 11:00",
  });
  assert.ok(!("owner" in u));
  assert.ok(!("hold_reason" in u));
  assert.ok(!("merged" in u));
  assert.equal(u.status, "work");
  assert.equal(u.check, "make");
  assert.deepEqual(u.scope, ["z"]);
  assert.deepEqual(u.depends_on, ["SPR-3-SERVER-B"]);
  assert.equal(u.cost, 0.25);
  assert.equal(u.updated, "2026-11-25 11:00");
  const raw = db.prepare("SELECT owner, hold_reason, merged FROM tasks WHERE id = ?").get(id) as Record<string, unknown>;
  assert.deepEqual({ ...raw }, { owner: null, hold_reason: null, merged: null });
  assert.equal(getTaskDetail(db, pid, id)?.body, "новое");
  assert.deepEqual(updateTask(db, pid, id, {}), u);
  assert.throws(() => updateTask(db, pid, "SPR-3-SERVER-NO", { title: "x" }));
});

test("updateTaskIf: второй вызов с тем же ожидаемым статусом возвращает undefined", () => {
  const { db, pid } = setup();
  const id = "SPR-3-SERVER-A";
  insertTask(db, mkTask(pid, id), "");
  const first = updateTaskIf(db, pid, id, ["new"], { status: "work", owner: "dev-1" });
  assert.equal(first?.status, "work");
  assert.equal(first?.owner, "dev-1");
  const second = updateTaskIf(db, pid, id, ["new"], { status: "work", owner: "dev-2" });
  assert.equal(second, undefined);
  assert.equal(getTask(db, pid, id)?.owner, "dev-1");
  assert.equal(updateTaskIf(db, pid, id, ["new", "work"], { title: "ок" })?.title, "ок");
  assert.equal(updateTaskIf(db, pid, "SPR-3-SERVER-NO", ["new"], { title: "x" }), undefined);
  assert.equal(updateTaskIf(db, pid, id, [], { title: "x" }), undefined);
});

test("журнал: addEvent, listEvents по id, getTaskDetail и каскад", () => {
  const { db, pid } = setup();
  const id = "SPR-3-SERVER-A";
  insertTask(db, mkTask(pid, id), "тело");
  const e1 = addEvent(db, pid, id, T0, "lead", "создана");
  const e2 = addEvent(db, pid, id, "2026-11-25 10:01", "dev-1", "взял");
  assert.ok(e2.id > e1.id);
  assert.deepEqual(listEvents(db, pid, id), [e1, e2]);
  const d = getTaskDetail(db, pid, id);
  assert.equal(d?.body, "тело");
  assert.deepEqual(d?.events, [e1, e2]);
  assert.equal(getTaskDetail(db, pid, "SPR-3-SERVER-NO"), undefined);
  db.prepare("DELETE FROM tasks WHERE project_id = ? AND id = ?").run(pid, id);
  assert.deepEqual(listEvents(db, pid, id), []);
  const left = db.prepare("SELECT COUNT(*) AS n FROM task_events").get() as { n: number };
  assert.equal(left.n, 0);
});

test("агенты и модели", () => {
  const { db } = setup();
  const a = insertAgent(db, { name: "dev-1", role: "worker", engine: "claude", allowed_commands: ["sheber"], budget_usd: 5 });
  assert.equal(a.model, undefined);
  assert.ok(!("instruction" in a));
  assert.equal(a.budget_usd, 5);
  assert.deepEqual(a.allowed_commands, ["sheber"]);
  const b = insertAgent(db, { name: "lead", role: "lead", engine: "claude", model: "opus", instruction: "рули", allowed_commands: [], budget_tokens: 1000 });
  assert.deepEqual(listAgents(db), [a, b]);
  assert.deepEqual(getAgentByName(db, "lead"), b);
  assert.equal(getAgentByName(db, "нет"), undefined);
  assert.equal(conflictCode(() => insertAgent(db, { name: "lead", role: "lead", engine: "x", allowed_commands: [] })), "conflict");

  const m = insertModel(db, {
    provider: "anthropic", model_id: "sonnet", connection: "cli",
    price_input: 3, price_output: 15, price_cache_read: 0.3, price_cache_write: 3.75,
  });
  assert.deepEqual(listModels(db).at(-1), m);
  assert.equal(m.connection, "cli");
  assert.equal(conflictCode(() => insertModel(db, { ...m, connection: "api_key" })), "conflict");
});

function addRun(
  db: DatabaseSync,
  pid: number,
  task: string | null,
  started: string,
  u: { tokens: number; cost: number; status?: string } | null,
): number {
  const run = insertRun(db, { project_id: pid, task_id: task, agent: "dev-1", role: "worker", engine: "claude", model: "sonnet", started });
  finishRun(db, run.id, { finished: started, status: "done", exit_code: 0, seconds: 10 });
  if (u) {
    insertUsage(db, {
      run_id: run.id, status: u.status ?? "ok", turns: 1, input: u.tokens - 20, output: 10, cache_read: 5, cache_write: 5,
      cost_usd: u.cost, model: "sonnet",
    });
  }
  return run.id;
}

test("запуски: insertRun, finishRun, listRuns, runningRuns, usage", () => {
  const { db, pid } = setup();
  const r = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine: "claude", started: "2026-11-25 10:00:00" });
  assert.equal(r.status, "running");
  assert.equal(r.task_id, null);
  assert.equal(r.exit_code, null);
  assert.ok(!("finished" in r));
  assert.ok(!("model" in r));
  const r2 = insertRun(db, { project_id: pid, task_id: "SPR-3-SERVER-A", agent: "dev-1", role: "worker", engine: "claude", model: "sonnet", started: "2026-11-25 10:01:00" });
  assert.equal(r2.model, "sonnet");
  assert.deepEqual(runningRuns(db).map((x) => x.id), [r.id, r2.id]);
  assert.deepEqual(runningRuns(db, pid + 1), []);
  const f = finishRun(db, r.id, { finished: "2026-11-25 10:05:00", status: "done", exit_code: 0, seconds: 300 });
  assert.equal(f.status, "done");
  assert.equal(f.exit_code, 0);
  assert.equal(f.finished, "2026-11-25 10:05:00");
  assert.equal(f.seconds, 300);
  assert.deepEqual(runningRuns(db, pid).map((x) => x.id), [r2.id]);
  assert.deepEqual(listRuns(db, { projectId: pid }).map((x) => x.id), [r.id, r2.id]);
  assert.deepEqual(listRuns(db, { projectId: pid, taskId: "SPR-3-SERVER-A" }).map((x) => x.id), [r2.id]);

  assert.equal(getUsage(db, r.id), undefined);
  const usage = { run_id: r.id, status: "ok", turns: 3, input: 1, output: 2, cache_read: 3, cache_write: 4, cost_usd: 0.5, model: "sonnet" };
  insertUsage(db, usage);
  assert.deepEqual(getUsage(db, r.id), usage);
  db.prepare("DELETE FROM runs WHERE id = ?").run(r.id);
  assert.equal(getUsage(db, r.id), undefined);
});

test("usageSummary(task): порядок по цене, затем токенам; как tests/run.sh", () => {
  const { db, pid } = setup();
  addRun(db, pid, "T-LOW", "2026-11-25 10:00:00", { tokens: 100, cost: 0.1 });
  addRun(db, pid, "T-TOPTOK", "2026-11-25 10:01:00", { tokens: 900, cost: 0.5 });
  addRun(db, pid, "T-TOP", "2026-11-25 10:02:00", { tokens: 500, cost: 0.5 });
  addRun(db, pid, "T-MID", "2026-11-25 10:03:00", { tokens: 300, cost: 0.2 });
  addRun(db, pid, "T-NOUSAGE", "2026-11-25 10:04:00", null);
  const s = usageSummary(db, "task");
  assert.deepEqual(s.rows.map((r) => r.key), ["T-TOPTOK", "T-TOP", "T-MID", "T-LOW"]);
  assert.equal(s.rows[0]?.tokens, 900);
  assert.equal(s.rows[0]?.runs, 1);
  assert.equal(s.rows[0]?.output, 10);
  assert.equal(s.rows[0]?.seconds, 10);
  assert.equal(s.total.runs, 4);
  assert.equal(s.total.tokens, 1800);
  assert.ok(Math.abs(s.total.cost_usd - 1.3) < 1e-9);
  assert.equal(s.failed, 0);
  assert.equal(usageSummary(db, "task", pid + 1).rows.length, 0);
});

test("usageSummary: failed, ключи agent/engine/model/day", () => {
  const { db, pid } = setup();
  addRun(db, pid, "T-1", "2026-11-24 23:59:59", { tokens: 100, cost: 0.1 });
  addRun(db, pid, "T-2", "2026-11-25 00:00:01", { tokens: 100, cost: 0.2, status: "error" });
  const s = usageSummary(db, "task");
  assert.equal(s.failed, 1);
  assert.equal(usageSummary(db, "task", pid).failed, 1);
  assert.deepEqual(usageSummary(db, "day").rows.map((r) => r.key), ["2026-11-25", "2026-11-24"]);
  assert.deepEqual(usageSummary(db, "agent").rows.map((r) => [r.key, r.runs]), [["dev-1", 2]]);
  assert.deepEqual(usageSummary(db, "engine").rows.map((r) => r.key), ["claude"]);
  assert.deepEqual(usageSummary(db, "model").rows.map((r) => r.key), ["sonnet"]);
});

test("usageSince: запуски раньше since не считаются", () => {
  const { db, pid } = setup();
  addRun(db, pid, "T-1", "2026-11-25 09:59:59", { tokens: 100, cost: 0.1 });
  addRun(db, pid, "T-2", "2026-11-25 10:00:00", { tokens: 200, cost: 0.2 });
  addRun(db, pid, "T-3", "2026-11-25 11:00:00", { tokens: 300, cost: 0.3 });
  const u = usageSince(db, "2026-11-25 10:00:00");
  assert.equal(u.tokens, 500);
  assert.ok(Math.abs(u.cost_usd - 0.5) < 1e-9);
  assert.deepEqual(usageSince(db, "2030-01-01 00:00:00"), { cost_usd: 0, tokens: 0 });
  assert.equal(usageSince(db, "2026-11-25 10:00:00", pid + 1).tokens, 0);
});
