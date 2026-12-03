import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { LATEST_SCHEMA_VERSION, migrate, openDb, schemaVersion } from "../src/db/index.ts";
import { getProject, getProjectByPath, insertProject, taskCounts, updateProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";

const T0 = "2026-11-25 10:00";

function mkProject(db: DatabaseSync, name: string) {
  return insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}` }), T0);
}

function mkTask(pid: number, id: string, status: Task["status"]): Task {
  return {
    id,
    project_id: pid,
    title: "Заголовок",
    sprint: 6,
    area: "SERVER",
    priority: "P1",
    status,
    branch: `task/${id}`,
    scope: [],
    depends_on: [],
    check: "npm test",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
  };
}

test("свежая база: версия 5, у нового проекта archived = false", () => {
  const db = openDb(":memory:");
  assert.equal(MIGRATIONS.length >= 5, true);
  assert.equal(schemaVersion(db), LATEST_SCHEMA_VERSION);
  assert.equal(mkProject(db, "demo").archived, false);
  db.close();
});

test("база версии 4 мигрирует до последней, проект читается с archived = false", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 4));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", T0);
  assert.deepEqual(migrate(db), { from: 4, to: MIGRATIONS.length });
  assert.equal(getProject(db, 1)!.archived, false);
  db.close();
});

test("updateProject archived: true и обратно, остальные поля не меняются", () => {
  const db = openDb(":memory:");
  const p = mkProject(db, "demo");
  const on = updateProject(db, p.id, { archived: true })!;
  assert.equal(getProject(db, p.id)!.archived, true);
  assert.deepEqual({ ...on, archived: false }, p);
  const off = updateProject(db, p.id, { archived: false })!;
  assert.equal(getProject(db, p.id)!.archived, false);
  assert.deepEqual(off, p);
  db.close();
});

test("getProjectByPath находит проект и возвращает undefined для чужого пути", () => {
  const db = openDb(":memory:");
  const p = mkProject(db, "demo");
  assert.deepEqual(getProjectByPath(db, "/tmp/demo"), p);
  assert.equal(getProjectByPath(db, "/tmp/other"), undefined);
  db.close();
});

test("taskCounts считает по статусам и только свой проект", () => {
  const db = openDb(":memory:");
  const a = mkProject(db, "a");
  const b = mkProject(db, "b");
  insertTask(db, mkTask(a.id, "SPR-6-SERVER-T1", "new"), "");
  insertTask(db, mkTask(a.id, "SPR-6-SERVER-T2", "new"), "");
  insertTask(db, mkTask(a.id, "SPR-6-SERVER-T3", "done"), "");
  insertTask(db, mkTask(b.id, "SPR-6-SERVER-T4", "work"), "");
  assert.deepEqual(taskCounts(db, a.id), { draft: 0, new: 2, work: 0, review: 0, hold: 0, done: 1, old: 0 });
  assert.deepEqual(taskCounts(db, b.id), { draft: 0, new: 0, work: 1, review: 0, hold: 0, done: 0, old: 0 });
  db.close();
});
