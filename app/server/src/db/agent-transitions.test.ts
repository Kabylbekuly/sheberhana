import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "./index.ts";
import { insertProject } from "./projects.ts";
import { insertRun } from "./runs.ts";
import { listTransitions, recordTransition } from "./agent-transitions.ts";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-trans" }), "2026-12-11 10:00");
  const run = insertRun(db, { project_id: p.id, task_id: null, agent: "a", role: "worker", engine: "fake", started: "2026-12-11 10:00:00" });
  return { db, run };
}

test("переходы запуска читаются по порядку с временем", () => {
  const { db, run } = setup();
  recordTransition(db, run.id, "working", "2026-12-11 10:00:01");
  recordTransition(db, run.id, "permission", "2026-12-11 10:00:05");
  recordTransition(db, run.id, "finished", "2026-12-11 10:00:09");
  const rows = listTransitions(db, run.id);
  assert.deepEqual(rows.map((r) => [r.state, r.at]), [
    ["working", "2026-12-11 10:00:01"],
    ["permission", "2026-12-11 10:00:05"],
    ["finished", "2026-12-11 10:00:09"],
  ]);
  assert.deepEqual(listTransitions(db, run.id + 1), []);
});

test("неизвестное состояние отвергается CHECK", () => {
  const { db, run } = setup();
  assert.throws(() => recordTransition(db, run.id, "bogus" as never, "2026-12-11 10:00:01"));
});

test("переходы удаляются вместе с запуском (CASCADE), индекс по run_id есть", () => {
  const { db, run } = setup();
  recordTransition(db, run.id, "working", "2026-12-11 10:00:01");
  db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
  assert.deepEqual(listTransitions(db, run.id), []);
  const idx = db.prepare("PRAGMA index_list(agent_transitions)").all() as { name: string }[];
  assert.ok(idx.some((i) => i.name === "idx_agent_transitions_run"));
});

test("запуск без внешнего ключа не пишется", () => {
  const { db } = setup();
  assert.throws(() => recordTransition(db, 99999, "working", "2026-12-11 10:00:01"));
});

test("старая база без таблицы мигрирует при открытии, данные прежних таблиц целы", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-trans-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "s.db");
  const first = openDb(file);
  const p = insertProject(first, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-old" }), "2026-12-11 10:00");
  const run = insertRun(first, { project_id: p.id, task_id: null, agent: "a", role: "worker", engine: "fake", started: "2026-12-11 10:00:00" });
  first.exec("DROP TABLE agent_transitions");
  first.prepare("DELETE FROM schema_migrations WHERE name LIKE '%agent_transitions%'").run();
  first.close();
  const db = openDb(file);
  t.after(() => db.close());
  recordTransition(db, run.id, "working", "2026-12-11 10:00:01");
  assert.equal(listTransitions(db, run.id).length, 1);
});
