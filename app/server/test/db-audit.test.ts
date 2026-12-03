import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AUDIT_GENESIS_HASH } from "@sheberhana/shared";
import { canonicalJson, computeAuditHash } from "../src/core/audit.ts";
import { openDb } from "../src/db/index.ts";
import * as auditDb from "../src/db/audit.ts";
import { getAuditEntry, insertAudit, listAudit, recordAudit, verifyAuditChain } from "../src/db/audit.ts";

test("db/audit.ts содержит только вставку и чтение — без update/delete", () => {
  const exported = Object.keys(auditDb).map((k) => k.toLowerCase());
  assert.ok(!exported.some((k) => k.includes("update") || k.includes("delete") || k.includes("remove") || k.includes("drop")));
  const src = fs.readFileSync(new URL("../src/db/audit.ts", import.meta.url), "utf8");
  assert.ok(!/\bUPDATE\s+audit_log\b/i.test(src));
  assert.ok(!/\bDELETE\s+FROM\s+audit_log\b/i.test(src));
});

test("canonicalJson не зависит от порядка ключей", () => {
  const a = canonicalJson({ b: 1, a: { z: true, y: [2, 1] } });
  const b = canonicalJson({ a: { y: [2, 1], z: true }, b: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"y":[2,1],"z":true},"b":1}');
});

test("цепочка хешей: вставка связывает prev_hash и verify подтверждает целостность", () => {
  const db = openDb(":memory:");
  assert.deepEqual(verifyAuditChain(db), { ok: true, checked: 0 });

  const e1 = insertAudit(db, {
    at: "2026-11-29 19:00:00",
    actor: "owner",
    action: "project.create",
    target: "project:1",
    project_id: 1,
    details: { name: "demo" },
  });
  const e2 = insertAudit(db, {
    at: "2026-11-29 19:01:00",
    actor: "mcp",
    action: "task.create",
    target: "SPR-1-SERVER-ONE",
    project_id: 1,
    details: { title: "one", priority: "P1" },
  });
  const e3 = insertAudit(db, {
    at: "2026-11-29 19:02:00",
    actor: "agent:auto-1",
    action: "task.take",
    target: "SPR-1-SERVER-ONE",
    project_id: 1,
    details: { agent: "auto-1" },
  });

  assert.equal(e1.prev_hash, AUDIT_GENESIS_HASH);
  assert.equal(e2.prev_hash, e1.hash);
  assert.equal(e3.prev_hash, e2.hash);
  assert.equal(
    e1.hash,
    computeAuditHash(AUDIT_GENESIS_HASH, {
      at: e1.at,
      actor: e1.actor,
      action: e1.action,
      target: e1.target,
      project_id: e1.project_id,
      details: e1.details,
    }),
  );
  assert.deepEqual(getAuditEntry(db, e2.id), e2);
  assert.deepEqual(verifyAuditChain(db), { ok: true, checked: 3 });
  db.close();
});

test("ручная правка или удаление записи в базе обнаруживается verifyAuditChain", () => {
  const seed = () => {
    const db = openDb(":memory:");
    const e1 = insertAudit(db, { at: "2026-11-29 19:00:00", actor: "owner", action: "project.create", target: "project:1", project_id: 1, details: { name: "a" } });
    const e2 = insertAudit(db, { at: "2026-11-29 19:01:00", actor: "mcp", action: "task.create", target: "T-1", project_id: 1, details: { title: "x" } });
    const e3 = insertAudit(db, { at: "2026-11-29 19:02:00", actor: "system", action: "task.merge", target: "T-1", project_id: 1, details: {} });
    return { db, e1, e2, e3 };
  };

  // правка actor
  {
    const { db, e2 } = seed();
    db.prepare("UPDATE audit_log SET actor = 'owner' WHERE id = ?").run(e2.id);
    assert.deepEqual(verifyAuditChain(db), { ok: false, checked: 2, broken_at: e2.id });
    db.close();
  }
  // правка details
  {
    const { db, e2 } = seed();
    db.prepare("UPDATE audit_log SET details = '{\"title\":\"tampered\"}' WHERE id = ?").run(e2.id);
    assert.deepEqual(verifyAuditChain(db), { ok: false, checked: 2, broken_at: e2.id });
    db.close();
  }
  // битый JSON в details
  {
    const { db, e2 } = seed();
    db.prepare("UPDATE audit_log SET details = '{broken' WHERE id = ?").run(e2.id);
    assert.deepEqual(verifyAuditChain(db), { ok: false, checked: 2, broken_at: e2.id });
    db.close();
  }
  // удаление записи из середины цепочки ломает следующую запись
  {
    const { db, e2, e3 } = seed();
    db.prepare("DELETE FROM audit_log WHERE id = ?").run(e2.id);
    assert.deepEqual(verifyAuditChain(db), { ok: false, checked: 2, broken_at: e3.id });
    db.close();
  }
  // удаление первой записи ломает вторую (prev_hash != genesis)
  {
    const { db, e1, e2 } = seed();
    db.prepare("DELETE FROM audit_log WHERE id = ?").run(e1.id);
    assert.deepEqual(verifyAuditChain(db), { ok: false, checked: 1, broken_at: e2.id });
    db.close();
  }
});

test("listAudit: фильтры по project_id и actor, пагинация before/limit", () => {
  const db = openDb(":memory:");
  const ids: number[] = [];
  ids.push(recordAudit(db, { at: "2026-11-29 19:00:00", actor: "owner", action: "project.create", target: "project:1", project_id: 1 }).id);
  ids.push(recordAudit(db, { at: "2026-11-29 19:01:00", actor: "mcp", action: "task.create", target: "T-1", project_id: 1 }).id);
  ids.push(recordAudit(db, { at: "2026-11-29 19:02:00", actor: "owner", action: "project.create", target: "project:2", project_id: 2 }).id);
  ids.push(recordAudit(db, { at: "2026-11-29 19:03:00", actor: "agent:dev-1", action: "task.take", target: "T-2", project_id: 2 }).id);
  ids.push(recordAudit(db, { at: "2026-11-29 19:04:00", actor: "automation:nightly", action: "runners.start", target: "project:1", project_id: 1 }).id);

  const p1 = listAudit(db, { project_id: 1 });
  assert.deepEqual(p1.items.map((x) => x.id), [ids[4], ids[1], ids[0]]);
  assert.equal(p1.next_before, null);

  const byActor = listAudit(db, { actor: "mcp" });
  assert.deepEqual(byActor.items.map((x) => x.id), [ids[1]]);

  const page1 = listAudit(db, { limit: 2 });
  assert.deepEqual(page1.items.map((x) => x.id), [ids[4], ids[3]]);
  assert.equal(page1.next_before, ids[3]);

  const page2 = listAudit(db, { limit: 2, before: page1.next_before! });
  assert.deepEqual(page2.items.map((x) => x.id), [ids[2], ids[1]]);
  assert.equal(page2.next_before, ids[1]);

  const page3 = listAudit(db, { limit: 2, before: page2.next_before! });
  assert.deepEqual(page3.items.map((x) => x.id), [ids[0]]);
  assert.equal(page3.next_before, null);
  db.close();
});
