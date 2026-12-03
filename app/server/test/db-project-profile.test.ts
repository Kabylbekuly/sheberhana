import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { getProject, insertProject, listProjects, updateProject } from "../src/db/projects.ts";

const T0 = "2026-11-26 10:00";
const PROFILE_VERSION = MIGRATIONS.findIndex((m) => m.name === "project_profile") + 1;

test("миграция паспорта: проект, созданный до неё, читается со значениями по умолчанию", () => {
  assert.ok(PROFILE_VERSION > 1);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, PROFILE_VERSION - 1));
  db.prepare("INSERT INTO projects (name, path, created) VALUES (?, ?, ?)").run("old", "/old", T0);
  assert.deepEqual(migrate(db), { from: PROFILE_VERSION - 1, to: MIGRATIONS.length });
  const p = getProject(db, 1)!;
  assert.equal(p.name, "old");
  assert.equal(p.description, "");
  assert.deepEqual(p.stack, []);
  assert.equal(p.goal, "");
  assert.equal(p.rules, "");
  assert.deepEqual(p.links, []);
  assert.equal(p.max_runners, 2);
  assert.equal(p.default_budget_usd, undefined);
  assert.equal(listProjects(db).length, 1);
  db.close();
});

test("insertProject и updateProject: поля паспорта пишутся и читаются", () => {
  const db = openDb(":memory:");
  const p = insertProject(
    db,
    CreateProjectSchema.parse({
      name: "demo",
      path: "/tmp/demo",
      description: "Что это",
      stack: ["TypeScript", "React"],
      goal: "Цель",
      rules: "Правила",
      links: [{ label: "репо", url: "https://example.com/r" }],
      max_runners: 4,
      default_budget_usd: 1.5,
    }),
    T0,
  );
  assert.equal(p.description, "Что это");
  assert.deepEqual(p.stack, ["TypeScript", "React"]);
  assert.equal(p.goal, "Цель");
  assert.equal(p.rules, "Правила");
  assert.deepEqual(p.links, [{ label: "репо", url: "https://example.com/r" }]);
  assert.equal(p.max_runners, 4);
  assert.equal(p.default_budget_usd, 1.5);

  const u = updateProject(db, p.id, { goal: "Новая цель", stack: ["SQLite"], links: [], max_runners: 1 })!;
  assert.equal(u.goal, "Новая цель");
  assert.deepEqual(u.stack, ["SQLite"]);
  assert.deepEqual(u.links, []);
  assert.equal(u.max_runners, 1);
  assert.equal(u.description, "Что это");
  assert.equal(u.default_budget_usd, 1.5);

  const cleared = updateProject(db, p.id, { default_budget_usd: null })!;
  assert.equal(cleared.default_budget_usd, undefined);
  db.close();
});

test("insertProject без полей паспорта: значения по умолчанию", () => {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0);
  assert.equal(p.description, "");
  assert.deepEqual(p.stack, []);
  assert.deepEqual(p.links, []);
  assert.equal(p.max_runners, 5);
  assert.equal(p.default_budget_usd, undefined);
  db.close();
});
