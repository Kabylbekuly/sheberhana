import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, DEFAULT_ROUTING, RoutingSettingsSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, getTask, insertTask, listEvents, updateTask } from "../src/db/tasks.ts";
import { getRun, insertRun } from "../src/db/runs.ts";

const T0 = "2026-11-25 10:00";
const S0 = "2026-11-25 10:00:00";

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: "Заголовок",
    sprint: 9,
    area: "SERVER",
    priority: "P1",
    status: "new",
    branch: `task/${id}`,
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
    ...extra,
  };
}

function routingRow(db: DatabaseSync): { value: string; updated_at: string } | undefined {
  const row = db.prepare("SELECT value, updated_at FROM settings WHERE key = 'routing'").get();
  return row ? { value: String(row.value), updated_at: String(row.updated_at) } : undefined;
}

test("свежая база: версия 7, в settings правила по умолчанию, равные DEFAULT_ROUTING", () => {
  assert.equal(MIGRATIONS[6]!.version, 7);
  assert.equal(MIGRATIONS[6]!.name, "complexity_routing");
  const db = openDb(":memory:");
  const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(version.user_version, MIGRATIONS.length);
  const row = routingRow(db);
  assert.ok(row, "строка routing есть");
  assert.match(row.updated_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const parsed = RoutingSettingsSchema.parse(JSON.parse(row.value));
  assert.deepEqual(parsed, DEFAULT_ROUTING);
  assert.equal(row.value, JSON.stringify(DEFAULT_ROUTING));
  db.close();
});

test("повторная миграция не перезаписывает правила (INSERT OR IGNORE)", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('routing', '{\"свои\":1}', ?)").run(S0);
  assert.deepEqual(migrate(db), { from: 6, to: MIGRATIONS.length });
  assert.deepEqual(routingRow(db), { value: '{"свои":1}', updated_at: S0 });
  db.exec(MIGRATIONS[6]!.sql.slice(MIGRATIONS[6]!.sql.indexOf("INSERT OR IGNORE")));
  assert.deepEqual(routingRow(db), { value: '{"свои":1}', updated_at: S0 });
  db.close();
});

test("база версии 6 с задачей, событием и запуском обновляется без потерь", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, engine, model, created, updated)
     VALUES (1, 'SPR-1-A-X', 'x', 1, 'A', 'P1', 'work', 'task/SPR-1-A-X', 'claude', 'sonnet', ?, ?)`,
  ).run(T0, T0);
  db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text, kind) VALUES (1, 'SPR-1-A-X', ?, 'dev-1', 'шаг', 'note')").run(T0);
  db.prepare(
    `INSERT INTO runs (project_id, task_id, agent, role, engine, model, started, status)
     VALUES (1, 'SPR-1-A-X', 'dev-1', 'worker', 'claude', 'sonnet', ?, 'running')`,
  ).run(S0);
  assert.deepEqual(migrate(db), { from: 6, to: MIGRATIONS.length });

  const task = getTask(db, 1, "SPR-1-A-X")!;
  assert.equal(task.title, "x");
  assert.equal(task.model, "sonnet");
  assert.ok(!("complexity" in task));
  assert.ok(!("complexity_auto" in task));
  const ev = listEvents(db, 1, "SPR-1-A-X");
  assert.deepEqual(ev.map((e) => [e.who, e.text, e.kind]), [["dev-1", "шаг", "note"]]);
  assert.ok(!("run_id" in ev[0]!));
  assert.equal(db.prepare("SELECT run_id FROM task_events").get()!.run_id, null);
  const run = getRun(db, 1)!;
  assert.equal(run.model, "sonnet");
  assert.ok(!("complexity" in run) && !("model_source" in run) && !("model_reason" in run));
  assert.equal(JSON.parse(routingRow(db)!.value).escalate_after, 2);
  db.close();
});

test("задача: вставка со сложностью, смена, сброс в null, complexity_auto", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;

  const plain = insertTask(db, mkTask(pid, "SPR-9-A-PLAIN"), "");
  assert.ok(!("complexity" in plain) && !("complexity_auto" in plain));
  assert.equal(db.prepare("SELECT complexity_auto FROM tasks WHERE id = 'SPR-9-A-PLAIN'").get()!.complexity_auto, 0);

  const t = insertTask(db, mkTask(pid, "SPR-9-A-X", { complexity: "hard", complexity_auto: true }), "");
  assert.equal(t.complexity, "hard");
  assert.equal(t.complexity_auto, true);

  const changed = updateTask(db, pid, t.id, { complexity: "easy" });
  assert.equal(changed.complexity, "easy");
  assert.equal(changed.complexity_auto, true, "не тронут, если не передан");

  const manual = updateTask(db, pid, t.id, { complexity_auto: false });
  assert.equal(manual.complexity, "easy");
  assert.ok(!("complexity_auto" in manual));
  assert.equal(db.prepare("SELECT complexity_auto FROM tasks WHERE id = 'SPR-9-A-X'").get()!.complexity_auto, 0);

  const cleared = updateTask(db, pid, t.id, { complexity: null });
  assert.ok(!("complexity" in cleared));
  assert.equal(db.prepare("SELECT complexity FROM tasks WHERE id = 'SPR-9-A-X'").get()!.complexity, null);

  assert.equal(updateTask(db, pid, t.id, { complexity: "normal", complexity_auto: true }).complexity, "normal");
  assert.equal(getTask(db, pid, t.id)!.complexity_auto, true);

  assert.throws(() => db.prepare("UPDATE tasks SET complexity = 'extreme' WHERE id = 'SPR-9-A-X'").run(), /CHECK/);
  assert.throws(() => insertTask(db, mkTask(pid, "SPR-9-A-BAD", { complexity: "huge" as Task["complexity"] }), ""), /CHECK/);
  assert.equal(getTask(db, pid, "SPR-9-A-BAD"), undefined);
  db.close();
});

test("запуск: три новых поля пишутся и читаются; без них — полей нет", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const base = { project_id: pid, task_id: "SPR-9-A-X", agent: "dev-1", role: "worker", engine: "claude", started: S0 } as const;

  const r = insertRun(db, {
    ...base,
    model: "claude-opus-5-5",
    complexity: "hard",
    model_source: "project_rule",
    model_reason: "правило проекта: сложная → claude-opus-5-5",
  });
  assert.equal(r.complexity, "hard");
  assert.equal(r.model_source, "project_rule");
  assert.equal(r.model_reason, "правило проекта: сложная → claude-opus-5-5");
  assert.deepEqual(getRun(db, r.id), r);

  const plain = insertRun(db, base);
  assert.ok(!("complexity" in plain) && !("model_source" in plain) && !("model_reason" in plain));
  const row = db.prepare("SELECT complexity, model_source, model_reason FROM runs WHERE id = ?").get(plain.id)!;
  assert.deepEqual({ ...row }, { complexity: null, model_source: null, model_reason: null });
  db.close();
});

test("addEvent с runId пишет run_id; без него — NULL; в API run_id нет", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  insertTask(db, mkTask(pid, "SPR-9-A-X"), "");
  const run = insertRun(db, { project_id: pid, task_id: "SPR-9-A-X", agent: "dev-1", role: "worker", engine: "claude", started: S0 });

  const linked = addEvent(db, pid, "SPR-9-A-X", T0, "sheber", "модель: claude-opus-5-5 — общее правило", "note", run.id);
  const free = addEvent(db, pid, "SPR-9-A-X", T0, "dev-1", "шаг");
  assert.ok(!("run_id" in linked));
  assert.equal(linked.kind, "note");
  assert.equal(free.kind, "note");
  const rows = db.prepare("SELECT id, run_id FROM task_events ORDER BY id").all().map((x) => ({ ...x }));
  assert.deepEqual(rows, [
    { id: linked.id, run_id: run.id },
    { id: free.id, run_id: null },
  ]);
  db.close();
});
