import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIT_GENESIS_HASH,
  AuditActorSchema,
  AuditEntrySchema,
  AuditListQuerySchema,
  AuditPageSchema,
  AuditVerifySchema,
} from "../src/index.ts";

test("AuditActorSchema принимает owner, owner@phone, mcp, system, agent:* и automation:*", () => {
  for (const ok of ["owner", "owner@phone", "mcp", "system", "agent:auto-1", "agent:backend-gemini-4-neon", "automation:42"]) {
    assert.equal(AuditActorSchema.parse(ok), ok);
  }
  for (const bad of ["", "user", "agent:", "automation:", "owner:1", "owner@", "owner@laptop"]) {
    assert.throws(() => AuditActorSchema.parse(bad), bad);
  }
});

test("AuditListQuerySchema разбирает фильтры и значения по умолчанию", () => {
  assert.deepEqual(AuditListQuerySchema.parse({}), { limit: 50 });
  assert.deepEqual(AuditListQuerySchema.parse({ project: "3", actor: "mcp", limit: "25", before: "100" }), {
    project: 3,
    actor: "mcp",
    limit: 25,
    before: 100,
  });
  assert.throws(() => AuditListQuerySchema.parse({ limit: "0" }));
  assert.throws(() => AuditListQuerySchema.parse({ limit: "201" }));
  assert.throws(() => AuditListQuerySchema.parse({ project: "abc" }));
  assert.throws(() => AuditListQuerySchema.parse({ before: "-1" }));
});

test("AuditEntrySchema, AuditPageSchema и AuditVerifySchema", () => {
  const hash = "a".repeat(64);
  const entry = AuditEntrySchema.parse({
    id: 1,
    at: "2026-11-29 19:50:00",
    actor: "owner",
    action: "project.create",
    target: "project:1",
    project_id: 1,
    details: { name: "demo" },
    prev_hash: AUDIT_GENESIS_HASH,
    hash,
  });
  const page = AuditPageSchema.parse({ items: [entry], next_before: null });
  assert.equal(page.items.length, 1);
  assert.deepEqual(AuditVerifySchema.parse({ ok: true, checked: 1 }), { ok: true, checked: 1 });
  assert.deepEqual(AuditVerifySchema.parse({ ok: false, checked: 2, broken_at: 2 }), {
    ok: false,
    checked: 2,
    broken_at: 2,
  });
  assert.throws(() => AuditEntrySchema.parse({ ...entry, hash: "short" }));
});
