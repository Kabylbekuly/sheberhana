import { test } from "node:test";
import assert from "node:assert/strict";
import { DiffFileSchema, TaskDiffSchema } from "../src/index.ts";
import type { DiffFile, TaskDiff } from "../src/index.ts";

const file: DiffFile = { path: "a.ts", status: "modified", added: 3, removed: 1 };
const diff: TaskDiff = {
  id: "SPR-4-SHARED-ADD_DIFF_SCHEMA",
  source: "branch",
  base: "main",
  head: "task/SPR-4-SHARED-ADD_DIFF_SCHEMA",
  files: [file],
  patch: "diff --git a/a.ts b/a.ts\n",
  truncated: false,
};

test("TaskDiff: корректный объект проходит", () => {
  assert.ok(TaskDiffSchema.safeParse(diff).success);
});

test("DiffFile: null у added/removed допустим (двоичный файл)", () => {
  assert.ok(DiffFileSchema.safeParse({ ...file, added: null, removed: null }).success);
});

test("DiffFile: отрицательное added отклоняется", () => {
  assert.equal(DiffFileSchema.safeParse({ ...file, added: -1 }).success, false);
});

test("TaskDiff: неизвестный source отклоняется", () => {
  assert.equal(TaskDiffSchema.safeParse({ ...diff, source: "other" }).success, false);
});
