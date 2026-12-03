import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate } from "../src/db/index.ts";
import { getProject, updateProject } from "../src/db/projects.ts";

const VERSION = MIGRATIONS.findIndex((m) => m.name === "project_check_fast") + 1;

test("миграция check_fast: старый проект читается с пустой быстрой проверкой, поле меняется и сбрасывается", () => {
  assert.ok(VERSION > 1);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, VERSION - 1));
  db.prepare("INSERT INTO projects (name, path, check_cmd, created) VALUES (?, ?, ?, ?)").run("old", "/old", "npm test", "2026-11-27 10:00");
  assert.deepEqual(migrate(db), { from: VERSION - 1, to: MIGRATIONS.length });
  assert.equal(getProject(db, 1)!.check_fast, "");
  assert.equal(getProject(db, 1)!.check, "npm test");
  assert.equal(updateProject(db, 1, { check_fast: "node scripts/check-fast.ts {main}" })!.check_fast, "node scripts/check-fast.ts {main}");
  // повторный PATCH без поля не трогает его
  assert.equal(updateProject(db, 1, { name: "old2" })!.check_fast, "node scripts/check-fast.ts {main}");
  assert.equal(updateProject(db, 1, { check_fast: "" })!.check_fast, "");
  db.close();
});
