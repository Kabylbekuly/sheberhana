import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentRatingSchema, ApiErrorSchema, ApproveSchema, RatingRowSchema, TaskRatingSchema, TaskSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";

const TOKEN = "t";

async function setup(opts: { review?: boolean } = {}) {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", afterClose: () => db.close() });
  const req = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-ratings-")));
  execFileSync("git", ["init", "-q", dir]);
  const p = await req("POST", "/api/projects", { name: "demo", path: dir, review: opts.review ?? false });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const pid = Number(p.body.id);
  const base = `/api/projects/${pid}`;
  // слияние — тем же путём, что очередь слияния (board.markMerged) на той же базе
  const board = createBoard({ db, bus: new EventBus() });
  const run = (id: string, model: string, agentId?: number) => {
    const r = insertRun(db, {
      project_id: pid,
      task_id: id,
      agent: "dev-1",
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
      role: "worker",
      engine: "claude",
      model,
      started: nowSecond(),
    });
    finishRun(db, r.id, { finished: nowSecond(), status: "ok", exit_code: 0, seconds: 30 });
  };
  /** Задача взята dev-1, есть запуск исполнителя, закрыта (в review, если проверка включена). */
  const closed = async (id: string, model = "claude-sonnet-5-5", agentId?: number) => {
    assert.equal((await req("POST", `${base}/tasks`, { id, title: `Задача ${id}` })).status, 201);
    assert.equal((await req("POST", `${base}/tasks/${id}/take`, { agent: "dev-1" })).status, 200);
    run(id, model, agentId);
    const d = await req("POST", `${base}/tasks/${id}/done`, { force: true });
    assert.equal(d.status, 200, JSON.stringify(d.body));
  };
  const merge = (id: string) => board.markMerged(pid, id, "abc123", "main");
  return { db, app, req, pid, base, closed, merge };
}

test("оценка владельца: только слитая задача (иначе 409), повторная заменяет, GET — оценки задачи", async () => {
  const s = await setup();
  await s.closed("SPR-1-X-A");
  const early = await s.req("POST", `${s.base}/tasks/SPR-1-X-A/rating`, { stars: 5 });
  assert.equal(early.status, 409);
  assert.equal(ApiErrorSchema.parse(early.body).error, "conflict");
  s.merge("SPR-1-X-A");
  const bad = await s.req("POST", `${s.base}/tasks/SPR-1-X-A/rating`, { stars: 0 });
  assert.equal(bad.status, 400);
  const first = await s.req("POST", `${s.base}/tasks/SPR-1-X-A/rating`, { stars: 3 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const r = TaskRatingSchema.parse(first.body);
  assert.equal(r.by_kind, "owner");
  assert.equal(r.model, "claude-sonnet-5-5");
  await s.req("POST", `${s.base}/tasks/SPR-1-X-A/rating`, { stars: 5, text: "чисто" });
  const got = await s.req("GET", `${s.base}/tasks/SPR-1-X-A/rating`);
  const list = z.array(TaskRatingSchema).parse(got.body);
  assert.deepEqual(list.map((x) => [x.by_kind, x.stars, x.text]), [["owner", 5, "чисто"]]);
  assert.equal((await s.req("GET", `${s.base}/tasks/SPR-1-X-NOPE/rating`)).status, 404);
  assert.equal((await s.req("POST", `/api/projects/999/tasks/SPR-1-X-A/rating`, { stars: 4 })).status, 404);
  await s.app.close();
});

test("звёзды проверяющего через approve; без звёзд одобрение как раньше; неверные звёзды — 400", async () => {
  const s = await setup({ review: true });
  await s.closed("SPR-1-X-A");
  await s.closed("SPR-1-X-B");
  assert.equal(ApproveSchema.safeParse({ agent: "rev-1" }).success, true);

  const bad = await s.req("POST", `${s.base}/tasks/SPR-1-X-A/approve`, { agent: "rev-1", stars: 6 });
  assert.equal(bad.status, 400);
  assert.equal(TaskSchema.parse((await s.req("GET", `${s.base}/tasks/SPR-1-X-A`)).body).status, "review");

  const own = await s.req("POST", `${s.base}/tasks/SPR-1-X-A/approve`, { agent: "dev-1", stars: 5 });
  assert.equal(own.status, 403);
  assert.deepEqual((await s.req("GET", `${s.base}/tasks/SPR-1-X-A/rating`)).body, [], "отказ — без оценки");

  const ok = await s.req("POST", `${s.base}/tasks/SPR-1-X-A/approve`, { agent: "rev-1", text: "аккуратно", stars: 4 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(TaskSchema.parse(ok.body).status, "done");
  const list = z.array(TaskRatingSchema).parse((await s.req("GET", `${s.base}/tasks/SPR-1-X-A/rating`)).body);
  assert.deepEqual(list.map((x) => [x.by_kind, x.by_name, x.stars, x.text]), [["reviewer", "rev-1", 4, "аккуратно"]]);

  const plain = await s.req("POST", `${s.base}/tasks/SPR-1-X-B/approve`, { agent: "rev-1" });
  assert.equal(plain.status, 200);
  assert.equal(TaskSchema.parse(plain.body).status, "done");
  assert.deepEqual((await s.req("GET", `${s.base}/tasks/SPR-1-X-B/rating`)).body, []);
  await s.app.close();
});

test("GET /api/ratings: анонимные строки по моделям, days и complexity проверяются; карточка агента", async () => {
  const s = await setup();
  const role = getRoleByKey(s.db, "techlead")!;
  const a = insertAgent(s.db, { name: "lead-fable", role: "worker", engine: "claude", model: "claude-fable-5-2", allowed_commands: [], role_id: role.id });
  for (const [id, model] of [
    ["SPR-1-X-A", "claude-sonnet-5-5"],
    ["SPR-1-X-B", "claude-sonnet-5-5"],
    ["SPR-1-X-C", "claude-opus-5-5"],
    ["SPR-1-X-D", "claude-haiku-5-5"],
  ] as const) {
    await s.closed(id, model);
    s.merge(id);
  }
  await s.closed("SPR-1-X-E", "claude-fable-5-2", a.id);
  s.merge("SPR-1-X-E");
  await s.req("POST", `${s.base}/tasks/SPR-1-X-E/rating`, { stars: 5 });

  const res = await s.req("GET", "/api/ratings?days=0");
  assert.equal(res.status, 200);
  const rows = z.array(RatingRowSchema).parse(res.body);
  const by = new Map(rows.map((r) => [r.label, r]));
  assert.equal(by.get("Sonnet (без агента)")?.tasks, 2);
  assert.equal(by.get("Opus (без агента)")?.tasks, 1);
  assert.equal(by.get("Haiku (без агента)")?.tasks, 1);
  const lead = by.get(`${role.title} · Fable`)!;
  assert.equal(lead.tasks, 1);
  assert.equal(lead.owner_stars, 5);

  const leads = z.array(RatingRowSchema).parse((await s.req("GET", "/api/ratings?days=0&role=techlead")).body);
  assert.deepEqual(leads.map((r) => r.agent_id), [a.id]);
  assert.equal(z.array(RatingRowSchema).parse((await s.req("GET", "/api/ratings?complexity=hard")).body).length, 0);
  assert.equal(z.array(RatingRowSchema).parse((await s.req("GET", "/api/ratings")).body).length, 4, "по умолчанию 30 дней");
  assert.equal((await s.req("GET", "/api/ratings?days=-1")).status, 400);
  assert.equal((await s.req("GET", "/api/ratings?days=x")).status, 400);
  assert.equal((await s.req("GET", "/api/ratings?complexity=giant")).status, 400);

  const card = await s.req("GET", `/api/ratings/agents/${a.id}?days=0`);
  assert.equal(card.status, 200);
  const c = AgentRatingSchema.parse(card.body);
  assert.equal(c.row.label, `${role.title} · Fable`);
  assert.deepEqual(c.tasks.map((t) => [t.task_id, t.owner_stars]), [["SPR-1-X-E", 5]]);
  assert.equal((await s.req("GET", "/api/ratings/agents/999")).status, 404);
  assert.equal((await s.req("GET", "/api/ratings/agents/abc")).status, 404);
  await s.app.close();
});
