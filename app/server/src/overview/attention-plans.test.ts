import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { insertPlan, updatePlan } from "../db/plans.ts";
import { insertProject } from "../db/projects.ts";
import { PLANS_SQL } from "./attention-sql.ts";

const T = "2026-12-11 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-plans-dedup" }), "2026-12-11 10:00").id;
  const q = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/demo-plans-dedup-2" }), "2026-12-11 10:00").id;
  return { db, p, q };
}

function plan(db: DatabaseSync, p: number, goal: string, status: string): number {
  const pl = insertPlan(db, { project_id: p, goal, engine: "claude", max_turns: 5, created: T } as never);
  updatePlan(db, pl.id, { status, updated: T } as never);
  return pl.id;
}

const ids = (db: DatabaseSync): number[] =>
  (db.prepare(PLANS_SQL).all(null) as { id: number }[]).map((r) => Number(r.id)).sort((a, b) => a - b);

test("failed скрыт, если позже есть план той же цели (не failed)", () => {
  const { db, p } = setup();
  const f = plan(db, p, "цель", "failed");
  assert.deepEqual(ids(db), [f]);
  const a = plan(db, p, "  цель ", "approved");
  assert.deepEqual(ids(db), []);
  assert.ok(a > f);
});

test("одинаковые failed склеиваются в последний", () => {
  const { db, p } = setup();
  plan(db, p, "цель", "failed");
  plan(db, p, "цель", "failed");
  const last = plan(db, p, "цель ", "failed");
  assert.deepEqual(ids(db), [last]);
});

test("разные цели и проекты не склеиваются; ready не затронут; более ранний план не скрывает", () => {
  const { db, p, q } = setup();
  const a = plan(db, p, "раз", "failed");
  const b = plan(db, p, "два", "failed");
  const c = plan(db, q, "раз", "failed");
  const r1 = plan(db, p, "три", "ready");
  const r2 = plan(db, p, "три", "ready");
  assert.deepEqual(ids(db), [a, b, c, r1, r2]);
  const early = plan(db, p, "четыре", "approved");
  const f = plan(db, p, "четыре", "failed");
  assert.deepEqual(ids(db), [a, b, c, r1, r2, f]);
  assert.ok(early < f);
});
