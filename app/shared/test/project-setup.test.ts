import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KitImportResultSchema,
  ProjectInspectionSchema,
  ProjectOverviewSchema,
  ProjectSchema,
  TryCheckSchema,
  UpdateProjectSchema,
} from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(schema.safeParse(v).success);
const bad = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.ok(!schema.safeParse(v).success);

const project = {
  id: 1,
  name: "p",
  path: "/r",
  main_branch: "main",
  check: "npm test",
  setup: "",
  conflict_zones: [],
  commands: [],
  review: false,
  auto_merge: false,
  created: "2026-11-25 14:40",
};

const empty = { value: "", why: "" };
const emptyList = { value: [], why: "" };

test("ProjectSchema: archived необязателен; UpdateProjectSchema принимает archived", () => {
  ok(ProjectSchema, project);
  ok(ProjectSchema, { ...project, archived: true });
  ok(UpdateProjectSchema, { archived: true });
});

test("TryCheckSchema: значение по умолчанию и границы", () => {
  assert.equal(TryCheckSchema.parse({ path: "/r", check: "npm test" }).timeout_sec, 120);
  bad(TryCheckSchema, { path: "/r", check: "npm test", timeout_sec: 0 });
  bad(TryCheckSchema, { path: "/r", check: "npm test", timeout_sec: 601 });
  ok(TryCheckSchema, { path: "/r", check: "npm test", timeout_sec: 600 });
  bad(TryCheckSchema, { path: "/r", check: "   " });
  bad(TryCheckSchema, { path: "r", check: "npm test" });
});

test("ProjectInspectionSchema: полный пример и «папки нет»", () => {
  ok(ProjectInspectionSchema, {
    path: "/r",
    exists: true,
    is_dir: true,
    is_git: true,
    root: "/r",
    is_root: true,
    current_branch: "main",
    dirty: ["a.ts"],
    dirty_count: 1,
    connected: { id: 1, name: "p", archived: false },
    stacks: [
      { dir: "", kind: "npm", why: "package.json" },
      { dir: "backend", kind: "composer", why: "backend/composer.json" },
    ],
    kit: {
      counts: { new: 1, work: 0, review: 0, hold: 0, done: 2, old: 0 },
      commands: ["npm test"],
      check: "npm test",
      setup: null,
      notes: ["в PROJECT.md разные check по областям"],
    },
    suggest: {
      name: { value: "r", why: "имя папки" },
      main_branch: { value: "main", why: "git" },
      check: { value: "npm test", why: "package.json" },
      setup: empty,
      commands: { value: ["npm"], why: "package.json" },
      conflict_zones: emptyList,
    },
    warnings: [],
  });
  ok(ProjectInspectionSchema, {
    path: "/nope",
    exists: false,
    is_dir: false,
    is_git: false,
    root: null,
    is_root: false,
    current_branch: null,
    dirty: [],
    dirty_count: 0,
    connected: null,
    stacks: [],
    kit: null,
    suggest: {
      name: empty,
      main_branch: empty,
      check: empty,
      setup: empty,
      commands: emptyList,
      conflict_zones: emptyList,
    },
    warnings: ["папки нет"],
  });
});

test("KitImportResultSchema: id должен подходить под TaskIdSchema", () => {
  ok(KitImportResultSchema, {
    imported: [{ id: "SPR-1-WEB-FIX_X", status: "done", from: "done" }],
    skipped: [{ file: "sheberhana/done/X.md", reason: "плохой id" }],
  });
  bad(KitImportResultSchema, {
    imported: [{ id: "bad id", status: "done", from: "done" }],
    skipped: [],
  });
});

test("ProjectOverviewSchema: counts по всем семи статусам", () => {
  const counts = { draft: 0, new: 1, work: 0, review: 0, hold: 0, done: 2, old: 0 };
  const readiness = { items: [{ key: "check", label: "Команда проверки задана", done: true }], done: 1, total: 1 };
  const over = { ...project, path_exists: true, current_branch: "main", counts, runners: 0, readiness };
  ok(ProjectOverviewSchema, over);
  const { draft: _d, ...rest } = counts;
  bad(ProjectOverviewSchema, { ...over, counts: rest });
  // readiness и паспорт необязательны в схеме; неверная readiness — ошибка
  const { readiness: _r, ...noReadiness } = over;
  ok(ProjectOverviewSchema, noReadiness);
  bad(ProjectOverviewSchema, { ...over, readiness: { items: [{ key: "nope", label: "x", done: true }], done: 1, total: 1 } });
  ok(ProjectOverviewSchema, { ...over, description: "d", stack: ["TS"], max_runners: 2 });
});
