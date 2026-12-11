import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentStatsSchema, ApiErrorSchema, CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "./app.ts";
import { openDb } from "../db/index.ts";
import { recordTransition } from "../db/agent-transitions.ts";
import { insertProject } from "../db/projects.ts";
import { finishRun, insertRun } from "../db/runs.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "one", path: "/tmp/p-agent-stats" }), "2026-12-01 00:00").id;
  const app = buildApp({ db, token: TOKEN, version: "t" });
  t.after(() => app.close());
  return { db, p, get: (url: string) => app.inject({ method: "GET", url, headers: AUTH }) };
}

test("GET /api/usage/agent-stats: ответ проходит схему, период по умолчанию — week", async (t) => {
  const { db, p, get } = setup(t);
  const r = insertRun(db, { project_id: p, task_id: null, agent: "a1", role: "worker", engine: "claude", started: "2026-12-11 10:00:00" });
  recordTransition(db, r.id, "working", "2026-12-11 10:00:00");
  finishRun(db, r.id, { finished: "2026-12-11 10:00:07", status: "done", exit_code: 0, seconds: 7 });
  const def = await get("/api/usage/agent-stats");
  assert.equal(def.statusCode, 200);
  assert.equal(AgentStatsSchema.parse(def.json()).period, "week");
  const all = AgentStatsSchema.parse((await get(`/api/usage/agent-stats?period=all&project=${p}`)).json());
  assert.deepEqual(all.by_agent, [{ key: "a1", work_s: 7, wait_s: 0, idle_s: 0, runs: 1 }]);
});

test("неверные параметры: period → 400, чужой проект → 404, повтор параметра → 400", async (t) => {
  const { get } = setup(t);
  const bad = await get("/api/usage/agent-stats?period=year");
  assert.equal(bad.statusCode, 400);
  ApiErrorSchema.parse(bad.json());
  assert.equal((await get("/api/usage/agent-stats?project=999")).statusCode, 404);
  assert.equal((await get("/api/usage/agent-stats?project=abc")).statusCode, 404);
  assert.equal((await get("/api/usage/agent-stats?project=1&project=2")).statusCode, 400);
  assert.equal((await get("/api/usage/agent-stats?period=all&period=week")).statusCode, 400);
});

test("без токена — 401", async (t) => {
  const { db } = setup(t);
  void db;
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "t" });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/usage/agent-stats" });
  assert.equal(res.statusCode, 401);
});
