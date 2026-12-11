import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LookSuggestionSchema,
  STALL_CASES_KEEP,
  STALL_QUERIES_KEEP,
  StallCaseSchema,
  StallSnapshotSchema,
} from "../src/index.ts";

const slot = { running: 1, waiting: 2, limit: 2 };
const snapshot = {
  active_requests: [{ method: "GET", route: "/api/x", running_ms: 1234.5 }],
  recent_handlers: [{ method: "POST", route: "/api/y", ms: 12 }],
  queries: [{ sql: "SELECT 1", ms: 3.5, at: 1765000000000 }],
  checks: { full: slot, fast: { running: 0, waiting: 0, limit: 4 } },
  runners: [
    { project_id: 1, name: "auto-1", task_id: "SPR-1-A-B", idle: false },
    { project_id: 1, name: "auto-2", task_id: null, idle: true },
  ],
};

test("константы", () => {
  assert.equal(STALL_QUERIES_KEEP, 30);
  assert.equal(STALL_CASES_KEEP, 200);
});

test("корректный случай проходит", () => {
  const c = { id: 1, at: 1765000000000, ms: 4200.5, snapshot, cause: "медленный запрос" };
  assert.deepEqual(StallCaseSchema.parse(c), c);
});

test("неверное отвергается", () => {
  assert.equal(StallSnapshotSchema.safeParse({ ...snapshot, queries: [{ sql: "x".repeat(201), ms: 1, at: 1 }] }).success, false);
  assert.equal(StallSnapshotSchema.safeParse({ ...snapshot, checks: { full: slot } }).success, false);
  assert.equal(StallSnapshotSchema.safeParse({ ...snapshot, runners: [{ project_id: 1, name: "a", idle: true }] }).success, false);
  assert.equal(StallCaseSchema.safeParse({ id: 1, at: 1, ms: 1, snapshot }).success, false);
  assert.equal(StallCaseSchema.safeParse({ id: 1, at: -1, ms: 1, snapshot, cause: "" }).success, false);
});

test("LookSuggestion: detail необязателен", () => {
  const s = {
    id: "hold_stale:3", rule: "hold_stale", project_id: 1, project_name: "p", task_id: null,
    title: "t", why: "w", ask: "a", action: { kind: "open", project_id: 1 }, score: 1, fingerprint: "f",
    status: "open", created: "2026-12-11 10:00:00",
  };
  const r = LookSuggestionSchema.safeParse(s);
  assert.equal(r.success, true, JSON.stringify(r.error?.issues));
  assert.deepEqual(LookSuggestionSchema.parse({ ...s, detail: ["a", "b"] }).detail, ["a", "b"]);
  assert.equal(LookSuggestionSchema.safeParse({ ...s, detail: [1] }).success, false);
});
