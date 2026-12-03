import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProjectTreeSchema,
  TREE_LINE_COUNT_MAX_BYTES,
  TREE_MAX_FILES,
  TreeFileDetailSchema,
  TreeZoneSchema,
} from "../src/index.ts";

test("константы и схемы дерева файлов разбирают корректный ответ", () => {
  assert.equal(TREE_MAX_FILES, 20_000);
  assert.equal(TREE_LINE_COUNT_MAX_BYTES, 1024 * 1024);
  assert.deepEqual(TreeZoneSchema.options, ["conflict_zone", "append_only"]);

  const tree = ProjectTreeSchema.parse({
    branch: "main",
    sha: "a".repeat(40),
    truncated: false,
    total: 2,
    files: [
      {
        path: "app/shared/src/index.ts",
        size: 1200,
        lines: 42,
        now: {
          active: [{ id: "SPR-40-SERVER-TREE", status: "work", owner: "auto-1" }],
          new: [{ id: "SPR-40-SERVER-NEXT", status: "new" }],
        },
        history: { count: 3, last: "2026-11-30T19:00:00+05:00" },
        zones: ["conflict_zone", "append_only"],
      },
      {
        path: "assets/logo.png",
        size: 4096,
        lines: null,
        now: { active: [], new: [] },
        history: { count: 0, last: null },
        zones: [],
      },
    ],
  });
  assert.equal(tree.files.length, 2);
  assert.equal(tree.files[1]!.lines, null);
});

test("TreeFileDetailSchema разбирает карточку файла и отклоняет неверные значения", () => {
  const detail = TreeFileDetailSchema.parse({
    path: "src/app.ts",
    exists: true,
    size: 512,
    lines: 20,
    zones: ["conflict_zone"],
    now: {
      active: [{ id: "SPR-1-SERVER-A", title: "Задача A", status: "work", owner: "auto-1" }],
      new: [],
    },
    history: [
      { id: "SPR-1-SERVER-OLD", title: "Старая задача", merged_at: "2026-11-29T10:00:00+00:00", status: "done" },
      { id: "SPR-0-SERVER-LEGACY", title: "До базы", merged_at: "2026-11-20T10:00:00+00:00", status: null },
    ],
  });
  assert.equal(detail.history.length, 2);
  assert.equal(detail.history[1]!.status, null);

  assert.equal(
    ProjectTreeSchema.safeParse({
      branch: "main",
      sha: "abc",
      truncated: false,
      total: 1,
      files: [{ path: "", size: 0, lines: 0, now: { active: [], new: [] }, history: { count: 0, last: null }, zones: [] }],
    }).success,
    false,
  );
  assert.equal(
    ProjectTreeSchema.safeParse({
      branch: "main",
      sha: "abc",
      truncated: false,
      total: 1,
      files: [
        { path: "a.ts", size: -1, lines: 0, now: { active: [], new: [] }, history: { count: 0, last: null }, zones: [] },
      ],
    }).success,
    false,
  );
  assert.equal(TreeZoneSchema.safeParse("unknown").success, false);
});
