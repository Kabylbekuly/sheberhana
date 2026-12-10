import { test } from "node:test";
import assert from "node:assert/strict";
import { RunSearchQuerySchema, RunSearchHitSchema, RunSearchResultSchema } from "../src/index.ts";

test("RunSearchQuery: годный запрос и значения по умолчанию", () => {
  assert.deepEqual(RunSearchQuerySchema.parse({ q: "миграция" }), { q: "миграция", limit: 10 });
  assert.deepEqual(RunSearchQuerySchema.parse({ q: "x", limit: "50", kind: "task" }), { q: "x", limit: 50, kind: "task" });
  assert.equal(RunSearchQuerySchema.parse({ q: "x".repeat(200), limit: 1 }).limit, 1);
});

test("RunSearchQuery: отказы", () => {
  assert.equal(RunSearchQuerySchema.safeParse({ q: "" }).success, false);
  assert.equal(RunSearchQuerySchema.safeParse({ q: "x".repeat(201) }).success, false);
  assert.equal(RunSearchQuerySchema.safeParse({ q: "x", limit: 0 }).success, false);
  assert.equal(RunSearchQuerySchema.safeParse({ q: "x", limit: 51 }).success, false);
  assert.equal(RunSearchQuerySchema.safeParse({ q: "x", kind: "epic" }).success, false);
});

const hit = {
  kind: "run",
  taskId: "SPR-1-X",
  runId: 7,
  title: "t",
  status: "done",
  files: ["a.ts"],
  snippet: "…найдено…",
  outcome: "сделано",
  at: "2026-12-10 18:30:00",
};

test("RunSearchResult: разбор результата", () => {
  const r = RunSearchResultSchema.parse({ hits: [hit, { ...hit, kind: "task", taskId: null, runId: null }], total: 2, indexed: 100, pending: 3 });
  assert.equal(r.hits.length, 2);
  assert.equal(r.hits[1]!.taskId, null);
  assert.equal(RunSearchHitSchema.safeParse({ ...hit, files: Array.from({ length: 11 }, (_, i) => `f${i}`) }).success, false);
  assert.equal(RunSearchResultSchema.safeParse({ hits: [], total: -1, indexed: 0, pending: 0 }).success, false);
});
