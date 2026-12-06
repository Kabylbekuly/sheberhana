import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";

const T0 = "2026-11-26 10:00";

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
