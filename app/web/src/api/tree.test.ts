import { afterEach, expect, test, vi } from "vitest";
import type { ProjectTree, TreeFileDetail } from "@sheberhana/shared";
import * as api from "./tree.ts";
import { qk } from "./index.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const tree: ProjectTree = {
  branch: "main",
  sha: "a".repeat(40),
  truncated: false,
  total: 1,
  files: [
    {
      path: "app/web/src/App.tsx",
      size: 1200,
      lines: 42,
      now: { active: [{ id: "SPR-40-WEB-TREE", status: "work", owner: "auto-3" }], new: [] },
      history: { count: 2, last: "2026-11-30T10:00:00Z" },
      zones: ["conflict_zone"],
    },
  ],
};

const fileDetail: TreeFileDetail = {
  path: "app/web/src/App.tsx",
  exists: true,
  size: 1200,
  lines: 42,
  zones: ["conflict_zone"],
  now: {
    active: [{ id: "SPR-40-WEB-TREE", title: "Дерево файлов", status: "work", owner: "auto-3" }],
    new: [],
  },
  history: [
    { id: "SPR-10-WEB-INIT", title: "Каркас сайта", merged_at: "2026-11-20T12:00:00Z", status: "done" },
  ],
};

checkCases([
  ["getProjectTree", () => api.getProjectTree(1), "GET", `${P}/tree`, undefined, tree],
  [
    "getProjectTreeFile",
    () => api.getProjectTreeFile(1, "app/web/src/App.tsx"),
    "GET",
    `${P}/tree/file?path=app%2Fweb%2Fsrc%2FApp.tsx`,
    undefined,
    fileDetail,
  ],
]);

test("ответ дерева не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/tree`]: { branch: "main" } });
  await expect(api.getProjectTree(1)).rejects.toThrow();
});

test("ключи запросов дерева", () => {
  expect(qk.projectTree(1)).toEqual(["projects", 1, "tree"]);
  expect(qk.projectTreeFile(1, "src/a.ts")).toEqual(["projects", 1, "tree", "file", "src/a.ts"]);
});
