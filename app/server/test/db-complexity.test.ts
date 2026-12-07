import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, DEFAULT_ROUTING, RoutingSettingsSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, getTask, insertTask, updateTask } from "../src/db/tasks.ts";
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

test("свежая база: в settings правила по умолчанию равны DEFAULT_ROUTING", () => {
  const db = openDb(":memory:");
  const row = routingRow(db);
  assert.ok(row, "строка routing есть");
  assert.match(row.updated_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  const parsed = RoutingSettingsSchema.parse(JSON.parse(row.value));
  assert.deepEqual(parsed, DEFAULT_ROUTING);
  assert.equal(row.value, JSON.stringify(DEFAULT_ROUTING));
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
