import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { redactProject } from "../src/auth/guard.ts";
import { routeProjectId, userAccess, userRoute } from "../src/auth/permissions.ts";
import {
  LOGIN_CODE_TTL_MS,
  USER_SESSION_TTL_MS,
  createUserSession,
  issueLoginCode,
  listUserSessions,
  redeemLoginCode,
  revokeAllUserSessions,
  secretHash,
  touchUserSession,
} from "../src/auth/sessions.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createUser, ensureProjectMember, patchUser } from "../src/db/users.ts";

// Коды входа, сессии людей и список прав — на уровне модулей (SPR-46-SERVER-USER_LOGIN).

const NOW = Date.parse("2026-12-02T10:00:00Z");

function setup() {
  const db = openDb(":memory:");
  const u = createUser(db, { name: "Аня", time: "2026-12-02 10:00:00" });
  return { db, uid: u.id };
}

test("код входа: один раз, до срока; в базе только хеш", () => {
  const { db, uid } = setup();
  const { code, expiresMs } = issueLoginCode(db, uid, NOW);
  assert.equal(expiresMs, NOW + LOGIN_CODE_TTL_MS);
  const row = db.prepare("SELECT * FROM user_login_codes").get() as Record<string, unknown>;
  assert.equal(row.code_hash, secretHash(code));
  assert.ok(!JSON.stringify(row).includes(code));
  assert.equal(redeemLoginCode(db, code, NOW + LOGIN_CODE_TTL_MS - 1), uid);
  assert.equal(redeemLoginCode(db, code, NOW + 1000), null);
  const late = issueLoginCode(db, uid, NOW).code;
  assert.equal(redeemLoginCode(db, late, NOW + LOGIN_CODE_TTL_MS), null);
  assert.equal(redeemLoginCode(db, "", NOW), null);
  assert.equal(redeemLoginCode(db, "x".repeat(500), NOW), null);
});

test("сессия: хеш, скользящий срок, отключённый человек — все сессии отозваны", () => {
  const { db, uid } = setup();
  createUserSession(db, uid, "secret-1", NOW, "UA".repeat(400));
  createUserSession(db, uid, "secret-2", NOW, "Safari");
  assert.equal((db.prepare("SELECT user_agent FROM user_sessions WHERE id = 1").get() as { user_agent: string }).user_agent.length, 300);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM user_sessions").all()).includes("secret-1"));
  // использование за день до конца срока продлевает его ещё на 30 дней
  const t1 = NOW + USER_SESSION_TTL_MS - 24 * 3600 * 1000;
  assert.ok(touchUserSession(db, "secret-1", t1));
  assert.ok(touchUserSession(db, "secret-1", t1 + USER_SESSION_TTL_MS - 1000));
  assert.equal(touchUserSession(db, "secret-2", t1 + USER_SESSION_TTL_MS), undefined);
  assert.equal(listUserSessions(db, uid, t1 + USER_SESSION_TTL_MS - 1000).length, 1);
  assert.equal(touchUserSession(db, "nope", NOW), undefined);

  createUserSession(db, uid, "secret-3", NOW, "");
  patchUser(db, uid, { disabled: true });
  assert.equal(touchUserSession(db, "secret-3", NOW), undefined);
  patchUser(db, uid, { disabled: false });
  assert.equal(touchUserSession(db, "secret-3", NOW), undefined, "включение не возвращает отозванные сессии");
  assert.equal(revokeAllUserSessions(db, uid, NOW), 0);
});

test("права: запрет по умолчанию, чужой проект — 404, наблюдатель не пишет, роль owner в проекте — как member", () => {
  const { db, uid } = setup();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/a", check: "true", review: false }), "2026-12-02 10:00").id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "b", path: "/tmp/b", check: "true", review: false }), "2026-12-02 10:00").id;
  const p = { pid: String(pid) };
  assert.deepEqual(userAccess(db, uid, "GET", "/api/projects/:pid/tasks", p), { ok: false, status: 404, message: "нет такого проекта" });
  ensureProjectMember(db, { project_id: pid, user_id: uid, role: "viewer", time: "2026-12-02 10:00:00", added_by: 1 });
  assert.equal(userAccess(db, uid, "GET", "/api/projects/:pid/tasks", p).ok, true);
  assert.equal(userAccess(db, uid, "HEAD", "/api/projects/:pid/tasks", p).ok, true);
  assert.equal((userAccess(db, uid, "POST", "/api/projects/:pid/room/messages", p) as { status: number }).status, 403);
  assert.equal((userAccess(db, uid, "POST", "/api/projects/:pid/merge", p) as { status: number }).status, 403);
  assert.equal((userAccess(db, uid, "GET", "/api/projects/:pid/tasks", { pid: String(other) }) as { status: number }).status, 404);
  assert.equal((userAccess(db, uid, "GET", undefined, {}) as { status: number }).status, 403);
  db.prepare("UPDATE project_members SET role = 'owner'").run();
  assert.equal(userAccess(db, uid, "POST", "/api/projects/:pid/room/messages", p).ok, true);
  assert.equal(userAccess(db, uid, "PATCH", "/api/projects/:id", { id: String(pid) }).ok, false);
  assert.equal(routeProjectId("/api/projects/:id", { id: "5" }), 5);
  assert.equal(routeProjectId("/api/projects/:pid/tasks/:id", { pid: "5", id: "9" }), 5);
  assert.equal(routeProjectId("/api/projects/:pid/tasks", { pid: "x" }), null);
  assert.equal(userRoute("GET", "/api/projects/:pid/runners"), undefined);
});

test("проект для человека: без путей и команд машины", () => {
  const out = redactProject({ id: 1, name: "a", path: "/Users/x/a", check: "npm test", check_fast: "npm t", setup: "npm ci", commands: ["npm"], clone_paths: ["node_modules"] });
  assert.deepEqual(out, { id: 1, name: "a", path: "/", check: "", check_fast: "", setup: "", commands: [] });
});
