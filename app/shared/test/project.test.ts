import assert from "node:assert/strict";
import { test } from "node:test";
import { AttentionItemSchema, AttentionKindSchema } from "../src/dashboard.ts";
import { GitGuardViewSchema } from "../src/project.ts";

const entry = { key: "core.hookspath", value: "***", hash: "abc" };
const old = { trusted: [entry], current: [entry], added: [], removed: [], trusted_at: "2026-12-10 10:00:00", trusted_auto: false };

test("GitGuardView: старый ответ без pending_accept читается как false", () => {
  const r = GitGuardViewSchema.parse(old);
  assert.equal(r.pending_accept, false);
});

test("GitGuardView: pending_accept true сохраняется, не булево отклоняется", () => {
  assert.equal(GitGuardViewSchema.parse({ ...old, pending_accept: true }).pending_accept, true);
  assert.equal(GitGuardViewSchema.safeParse({ ...old, pending_accept: "yes" }).success, false);
});

test("AttentionItem: вид git_guard с task_id null", () => {
  assert.ok(AttentionKindSchema.options.includes("git_guard"));
  const item = { kind: "git_guard", project_id: 3, project_name: "p", task_id: null, title: null, text: "t", time: "2026-12-10 10:00:00", who: null };
  assert.equal(AttentionItemSchema.safeParse(item).success, true);
  assert.equal(AttentionItemSchema.safeParse({ ...item, kind: "git_guards" }).success, false);
});
