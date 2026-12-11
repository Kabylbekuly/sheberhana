import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, RuleProposalSchema, engineProvider } from "@sheberhana/shared";
import type { ModelAreaReport } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertModel } from "../src/db/agents.ts";
import { insertExam, listExamItems, updateExamItem } from "../src/db/exams.ts";
import { effectiveRouting, getProjectRouting, getRouting, setProjectRouting } from "../src/db/routing.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRuleProposals } from "../src/api/rule-proposals.ts";
import { proposeRules } from "../src/routing/rule-proposals.ts";
import type { EngineAdapter } from "../src/engines/types.ts";

type Row = ModelAreaReport[number];
const row = (area: string, model: string, passed: number, total: number, cost: number, returns?: number): Row => ({
  area,
  engine: "claude",
  model,
  exam: { passed, total, avg_file_match: 1, avg_cost_usd: cost, avg_seconds: 10 },
  real: returns === undefined ? null : { tasks: 4, avg_returns: returns, avg_cost_usd: cost, avg_seconds: 10 },
});

test("порог выборки: меньше 3 экзаменов — нет предложения", () => {
  assert.deepEqual(proposeRules([row("WEB", "a", 2, 2, 0.1)], undefined), []);
  assert.equal(proposeRules([row("WEB", "a", 3, 3, 0.1)], undefined).length, 1);
});

test("порог доли: 0.7 проходит, 0.6 нет", () => {
  assert.equal(proposeRules([row("WEB", "a", 7, 10, 0.1)], undefined).length, 1);
  assert.equal(proposeRules([row("WEB", "a", 6, 10, 0.1)], undefined).length, 0);
});

test("из подходящих выбирается самая дешёвая; непрошедшая дешёвая не берётся", () => {
  const p = proposeRules(
    [row("WEB", "dear", 10, 10, 0.5), row("WEB", "cheap", 9, 10, 0.1 + 0.2), row("WEB", "bad", 1, 10, 0.01)],
    undefined,
  );
  assert.equal(p.length, 1);
  assert.equal(p[0]!.model, "cheap");
  assert.equal(p[0]!.current, null);
  assert.equal(p[0]!.reason, "прошла 9 из 10, $0.30 за задачу, возвратов нет данных; сейчас: правила нет");
});

test("возвраты больше 1 отменяют кандидата, ровно 1 — нет", () => {
  assert.deepEqual(proposeRules([row("WEB", "a", 10, 10, 0.1, 1.01)], undefined), []);
  const p = proposeRules([row("WEB", "a", 10, 10, 0.1, 1), row("WEB", "b", 10, 10, 0.9, 0.2)], undefined);
  assert.equal(p[0]!.model, "a");
  assert.match(p[0]!.reason, /возвратов 1;/);
  // дешёвый с возвратами отпал — берётся следующий
  assert.equal(proposeRules([row("WEB", "a", 10, 10, 0.1, 2), row("WEB", "b", 10, 10, 0.9, 0.2)], undefined)[0]!.model, "b");
});

test("совпадает с текущим правилом — предложения нет; иначе причина называет текущее", () => {
  const rep = [row("WEB", "a", 10, 10, 0.4)];
  assert.deepEqual(proposeRules(rep, { WEB: { engine: "claude", model: "a" } }), []);
  const p = proposeRules(rep, { WEB: { engine: "claude", model: "old" } });
  assert.equal(p[0]!.current?.model, "old");
  assert.match(p[0]!.reason, /сейчас: claude \/ old$/);
});

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-rule-proposals" }), "2026-12-01 10:00").id;
  const engines = { claude: {} as EngineAdapter };
  const app = Fastify();
  registerErrorHandler(app);
  registerRuleProposals(app, { db, engines });
  return { db, pid, app };
}

/** Экзамен из 3 задач: все прошли, цена за задачу — cost. */
function exam(db: ReturnType<typeof setup>["db"], pid: number, model: string, area: string, cost: number) {
  const e = insertExam(db, {
    project_id: pid, engine: "claude", model, size: 3, complexity: null, budget_usd: 5, started: "2026-12-01 10:00:00", area,
    items: [1, 2, 3].map((i) => ({ task_id: `${area}-${i}`, title: "t", complexity: "easy" as const, merged: `abc${i}`, area })),
  });
  for (const it of listExamItems(db, e.id)) updateExamItem(db, it.id, { status: "done", passed: true, cost_usd: cost, seconds: 10, file_match: 1 });
}

const post = (app: ReturnType<typeof setup>["app"], pid: number, body: unknown) =>
  app.inject({ method: "POST", url: `/api/projects/${pid}/rule-proposals/apply`, payload: body as object });

test("GET отдаёт предложения со схемой, 404 для чужого проекта", async (t) => {
  const { db, pid, app } = setup();
  t.after(() => app.close());
  exam(db, pid, "m1", "WEB", 0.4);
  const res = await app.inject({ method: "GET", url: `/api/projects/${pid}/rule-proposals` });
  assert.equal(res.statusCode, 200);
  const list = res.json().map((p: unknown) => RuleProposalSchema.parse(p));
  assert.equal(list.length, 1);
  assert.notEqual(list[0].reason, "");
  assert.equal((await app.inject({ method: "GET", url: "/api/projects/999/rule-proposals" })).statusCode, 404);
});

test("apply сохраняет прежние by_area и правила, effectiveRouting содержит новое", async (t) => {
  const { db, pid, app } = setup();
  t.after(() => app.close());
  insertModel(db, { provider: engineProvider("claude"), model_id: "m1", engine: "", name: "m1", tier: null, connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  setProjectRouting(db, pid, {
    rules: { easy: { engine: "claude", model: "e" }, normal: null, hard: null },
    escalate_after: 3,
    by_area: { SERVER: { engine: "claude", model: "keep" } },
  });
  exam(db, pid, "m1", "WEB", 0.4);
  const res = await post(app, pid, { area: "WEB", engine: "claude", model: "m1" });
  assert.equal(res.statusCode, 200, res.body);
  const own = getProjectRouting(db, pid);
  assert.deepEqual(own.by_area, { SERVER: { engine: "claude", model: "keep" }, WEB: { engine: "claude", model: "m1" } });
  assert.equal(own.rules.easy?.model, "e");
  assert.equal(own.escalate_after, 3);
  assert.deepEqual(effectiveRouting(getRouting(db), own).by_area?.WEB, { rule: { engine: "claude", model: "m1" }, from: "project" });
  assert.equal(res.json().effective.by_area.WEB.rule.model, "m1");
  // после применения предложения по области больше нет
  const again = await app.inject({ method: "GET", url: `/api/projects/${pid}/rule-proposals` });
  assert.deepEqual(again.json(), []);
});

test("apply устаревшего или чужого предложения — 409, правила не меняются", async (t) => {
  const { db, pid, app } = setup();
  t.after(() => app.close());
  insertModel(db, { provider: engineProvider("claude"), model_id: "m1", engine: "", name: "m1", tier: null, connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  exam(db, pid, "m1", "WEB", 0.4);
  assert.equal((await post(app, pid, { area: "WEB", engine: "claude", model: "other" })).statusCode, 409);
  assert.equal((await post(app, pid, { area: "SERVER", engine: "claude", model: "m1" })).statusCode, 409);
  assert.equal(getProjectRouting(db, pid).by_area, undefined);
});

test("apply: модели нет в каталоге или нет движка — 400; плохое тело — 400", async (t) => {
  const { db, pid, app } = setup();
  t.after(() => app.close());
  exam(db, pid, "m1", "WEB", 0.4);
  const res = await post(app, pid, { area: "WEB", engine: "claude", model: "m1" });
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /нет в каталоге/);
  assert.equal(getProjectRouting(db, pid).by_area, undefined);
  assert.equal((await post(app, pid, { area: "web", engine: "claude", model: "m1" })).statusCode, 400);
});
