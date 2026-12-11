import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { insertProject } from "../db/projects.ts";
import { MCP_REQUESTS_SQL, expireMcpRequests } from "./attention-sql.ts";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-mcp-expire" }), "2026-12-11 10:00").id;
  const q = insertProject(db, CreateProjectSchema.parse({ name: "old", path: "/tmp/demo-mcp-expire-2" }), "2026-12-11 10:00").id;
  return { db, p, q };
}

/** Запрос, созданный `hoursAgo` часов назад (локальное время, как datetime('now','localtime')). */
function req(db: DatabaseSync, projectId: number, hoursAgo: number): number {
  const row = db
    .prepare(
      `INSERT INTO mcp_requests (key_name, tool, project_id, created)
       VALUES ('k', 't', ?, datetime('now', 'localtime', ?)) RETURNING id`,
    )
    .get(projectId, `-${hoursAgo} hours`) as { id: number };
  return Number(row.id);
}

const listed = (db: DatabaseSync): number[] =>
  (db.prepare(MCP_REQUESTS_SQL).all(null) as { id: number }[]).map((r) => Number(r.id)).sort((a, b) => a - b);

const statusOf = (db: DatabaseSync, id: number): { status: string; result: string } => {
  const r = db.prepare("SELECT status, result FROM mcp_requests WHERE id = ?").get(id) as { status: string; result: string };
  return { status: r.status, result: r.result };
};

test("свежий запрос остаётся pending", () => {
  const { db, p } = setup();
  const a = req(db, p, 1);
  assert.deepEqual(listed(db), [a]);
  assert.equal(expireMcpRequests(db), 0);
  assert.equal(statusOf(db, a).status, "pending");
});

test("старше 72 ч: скрыт до прохода и истекает проходом", () => {
  const { db, p } = setup();
  const fresh = req(db, p, 71);
  const old1 = req(db, p, 73);
  const old2 = req(db, p, 100);
  assert.deepEqual(listed(db), [fresh]);
  assert.equal(expireMcpRequests(db), 2);
  assert.deepEqual(statusOf(db, old1), { status: "rejected", result: "истёк" });
  assert.equal(statusOf(db, old2).status, "rejected");
  assert.equal(statusOf(db, fresh).status, "pending");
});

test("архивный проект: свежие запросы скрыты и истекают, другой проект цел", () => {
  const { db, p, q } = setup();
  const a1 = req(db, q, 1);
  const a2 = req(db, q, 2);
  const live = req(db, p, 1);
  db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(q);
  assert.deepEqual(listed(db), [live]);
  assert.equal(expireMcpRequests(db), 2);
  assert.equal(statusOf(db, a1).status, "rejected");
  assert.equal(statusOf(db, a2).result, "истёк");
  assert.equal(statusOf(db, live).status, "pending");
});

test("без проекта (project_id 0) — только по возрасту", () => {
  const { db } = setup();
  const fresh = req(db, 0, 1);
  const old = req(db, 0, 80);
  assert.deepEqual(listed(db), [fresh]);
  assert.equal(expireMcpRequests(db), 1);
  assert.equal(statusOf(db, fresh).status, "pending");
  assert.equal(statusOf(db, old).status, "rejected");
});

test("решённые запросы проход не трогает", () => {
  const { db, p } = setup();
  const a = req(db, p, 200);
  db.prepare("UPDATE mcp_requests SET status = 'approved', result = 'ok' WHERE id = ?").run(a);
  assert.equal(expireMcpRequests(db), 0);
  assert.deepEqual(statusOf(db, a), { status: "approved", result: "ok" });
});
