import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { AGENT_PRESETS, AgentSchema, ApiErrorSchema, CreateProjectSchema } from "@sheberhana/shared";
import type { Agent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getAgent, insertModel } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, listRuns } from "../src/db/runs.ts";
import { ratingRows } from "../src/ratings/compute.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerAgents } from "../src/api/agents.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

function mkApp() {
  const db = openDb(":memory:");
  insertModel(db, {
    provider: "fake",
    model_id: "fake-1",
    connection: "cli",
    price_input: 0,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  const app = Fastify();
  registerErrorHandler(app);
  registerAgents(app, { db, engines: { fake: createFakeAdapter(), claude: createFakeAdapter() } });
  DBS.set(app, db);
  return app;
}

const DBS = new WeakMap<object, DatabaseSync>();
const dbOf = (app: object): DatabaseSync => DBS.get(app)!;

async function create(app: ReturnType<typeof mkApp>, payload: Record<string, unknown>) {
  return app.inject({ method: "POST", url: "/api/agents", payload });
}

function assertError(res: { statusCode: number; body: string }, code: number, error: string, text?: string): void {
  assert.equal(res.statusCode, code);
  const e = ApiErrorSchema.parse(JSON.parse(res.body));
  assert.equal(e.error, error);
  if (text) assert.match(e.message, new RegExp(text));
}

test("создание и чтение агента", async () => {
  const app = mkApp();
  const res = await create(app, { name: "a1", role: "worker", engine: "fake", model: "fake-1" });
  assert.equal(res.statusCode, 201);
  const a = AgentSchema.parse(res.json());
  assert.equal(a.model, "fake-1");
  assert.deepEqual(a.allowed_commands, []);
  const got = await app.inject({ method: "GET", url: "/api/agents/" + a.id });
  assert.deepEqual(got.json(), a);
  const list = await app.inject({ method: "GET", url: "/api/agents" });
  assert.deepEqual(list.json(), [a]);
});

test("модель claude из засева подходит движку claude", async () => {
  const app = mkApp();
  const res = await create(app, { name: "c1", role: "lead", engine: "claude", model: "claude-sonnet-5-5" });
  assert.equal(res.statusCode, 201);
});

test("дубль имени — 409", async () => {
  const app = mkApp();
  await create(app, { name: "a1", role: "worker", engine: "fake" });
  const res = await create(app, { name: "a1", role: "worker", engine: "fake" });
  assert.equal(res.statusCode, 409);
});

test("создание: неизвестный движок, чужая модель, плохая команда — 400", async () => {
  const app = mkApp();
  let res = await create(app, { name: "a", role: "worker", engine: "nope" });
  assertError(res, 400, "bad_request", "нет движка nope");
  res = await create(app, { name: "a", role: "worker", engine: "fake", model: "claude-sonnet-5-5" });
  assertError(res, 400, "bad_request", "нет в каталоге для движка fake");
  res = await create(app, { name: "a", role: "worker", engine: "fake", allowed_commands: ["npm test && rm"] });
  assert.equal(res.statusCode, 400);
});

test("правка инструкции, команд, потолков и снятие через null", async () => {
  const app = mkApp();
  const a = (await create(app, { name: "a", role: "worker", engine: "fake", model: "fake-1" })).json();
  let res = await app.inject({
    method: "PATCH",
    url: "/api/agents/" + a.id,
    payload: { instruction: "do", allowed_commands: ["npm test"], budget_usd: 5, budget_tokens: 1000 },
  });
  assert.equal(res.statusCode, 200);
  let p = AgentSchema.parse(res.json());
  assert.equal(p.instruction, "do");
  assert.deepEqual(p.allowed_commands, ["npm test"]);
  assert.equal(p.budget_usd, 5);
  assert.equal(p.budget_tokens, 1000);
  res = await app.inject({
    method: "PATCH",
    url: "/api/agents/" + a.id,
    payload: { model: null, budget_usd: null, instruction: null },
  });
  p = AgentSchema.parse(res.json());
  assert.equal(p.model, undefined);
  assert.equal(p.budget_usd, undefined);
  assert.equal(p.instruction, undefined);
  assert.equal(p.budget_tokens, 1000);
});

test("смена движка: неподходящая модель — 400, без модели — можно", async () => {
  const app = mkApp();
  const a = (await create(app, { name: "a", role: "worker", engine: "fake", model: "fake-1" })).json();
  let res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { engine: "claude" } });
  assertError(res, 400, "bad_request", "нет в каталоге для движка claude");
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { engine: "claude", model: null } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().engine, "claude");
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { engine: "nope" } });
  assertError(res, 400, "bad_request", "нет движка nope");
});

test("name в PATCH — 400; неизвестный агент — 404", async () => {
  const app = mkApp();
  const a = (await create(app, { name: "a", role: "worker", engine: "fake" })).json();
  let res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { name: "b" } });
  assert.equal(res.statusCode, 400);
  res = await app.inject({ method: "PATCH", url: "/api/agents/999", payload: { role: "lead" } });
  assert.equal(res.statusCode, 404);
  res = await app.inject({ method: "GET", url: "/api/agents/999" });
  assert.equal(res.statusCode, 404);
  res = await app.inject({ method: "GET", url: "/api/agents/abc" });
  assert.equal(res.statusCode, 404);
});

// --- агент = роль × модель ---

function roleIdOf(app: object, key: string): number {
  return dbOf(app).prepare("SELECT id FROM roles WHERE key = ?").get(key)!.id as number;
}

function modelIdOf(app: object, modelId: string): number {
  return dbOf(app).prepare("SELECT id FROM models WHERE model_id = ?").get(modelId)!.id as number;
}

function batch(app: ReturnType<typeof mkApp>, payload: Record<string, unknown>) {
  return app.inject({ method: "POST", url: "/api/agents/batch", payload });
}

async function agentCount(app: ReturnType<typeof mkApp>): Promise<number> {
  return ((await app.inject({ method: "GET", url: "/api/agents" })).json() as unknown[]).length;
}

test("пачка: techlead-opus и techlead-fable одним запросом, права lead, движок и модель", async () => {
  const app = mkApp();
  const techlead = roleIdOf(app, "techlead");
  const opus = modelIdOf(app, "claude-opus-5-5");
  const fable = modelIdOf(app, "claude-fable-5-2");
  const res = await batch(app, { role_id: techlead, models: [opus, fable], instruction: "кратко", budget_usd: 2 });
  assert.equal(res.statusCode, 201);
  const body = res.json() as { created: unknown[]; skipped: unknown[] };
  const created = body.created.map((a) => AgentSchema.parse(a));
  assert.deepEqual(body.skipped, []);
  assert.deepEqual(
    created.map((a) => [a.name, a.role, a.engine, a.model, a.role_id, a.instruction, a.budget_usd]),
    [
      ["techlead-opus", "lead", "claude", "claude-opus-5-5", techlead, "кратко", 2],
      ["techlead-fable", "lead", "claude", "claude-fable-5-2", techlead, "кратко", 2],
    ],
  );
  const list = (await app.inject({ method: "GET", url: "/api/agents" })).json() as Agent[];
  assert.deepEqual(
    list.map((a) => a.name),
    ["techlead-opus", "techlead-fable"],
  );
});

test("пачка: занятое имя пропускается с причиной, остальные создаются", async () => {
  const app = mkApp();
  const backend = roleIdOf(app, "backend");
  const opus = modelIdOf(app, "claude-opus-5-5");
  const fake = modelIdOf(app, "fake-1");
  await create(app, { name: "backend-opus", role: "worker", engine: "claude" });
  const res = await batch(app, { role_id: backend, models: [opus, fake] });
  assert.equal(res.statusCode, 201);
  const body = res.json() as { created: Agent[]; skipped: { model: number; name: string; reason: string }[] };
  assert.deepEqual(
    body.created.map((a) => [a.name, a.role, a.engine, a.model]),
    [["backend-fake-1", "worker", "fake", "fake-1"]],
  );
  assert.equal(body.skipped.length, 1);
  assert.equal(body.skipped[0]?.model, opus);
  assert.equal(body.skipped[0]?.name, "backend-opus");
  assert.match(body.skipped[0]!.reason, /уже есть/);
  // всё занято — 200 и пустой created
  const again = await batch(app, { role_id: backend, models: [opus, fake] });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().created.length, 0);
  assert.equal(again.json().skipped.length, 2);
});

test("пачка: неизвестная роль или модель — 400, ничего не создаётся", async () => {
  const app = mkApp();
  const techlead = roleIdOf(app, "techlead");
  const opus = modelIdOf(app, "claude-opus-5-5");
  let res = await batch(app, { role_id: 9999, models: [opus] });
  assertError(res, 400, "bad_request", "роли 9999 нет");
  res = await batch(app, { role_id: techlead, models: [opus, 9999] });
  assertError(res, 400, "bad_request", "модели 9999 нет");
  res = await batch(app, { role_id: techlead, models: [] });
  assert.equal(res.statusCode, 400);
  res = await batch(app, { role_id: techlead, models: [opus], extra: 1 });
  assert.equal(res.statusCode, 400);
  assert.equal(await agentCount(app), 0);
});

test("пачка: модель движка, которого нет, — 400, ничего не создаётся", async () => {
  const app = mkApp();
  insertModel(dbOf(app), {
    provider: "google",
    model_id: "gemini-2.5-pro",
    engine: "gemini",
    name: "Gemini 2.5 Pro",
    connection: "cli",
    price_input: 0,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  const res = await batch(app, {
    role_id: roleIdOf(app, "backend"),
    models: [modelIdOf(app, "claude-opus-5-5"), modelIdOf(app, "gemini-2.5-pro")],
  });
  assertError(res, 400, "bad_request", "нет движка gemini");
  assert.equal(await agentCount(app), 0);
});

test("создание с role_id: права из роли, имя по умолчанию, несовпадающий role — 400", async () => {
  const app = mkApp();
  const devlead = roleIdOf(app, "devlead");
  let res = await create(app, { role_id: devlead, engine: "claude", model: "claude-sonnet-5-5" });
  assert.equal(res.statusCode, 201);
  let a = AgentSchema.parse(res.json());
  assert.deepEqual([a.name, a.role, a.role_id], ["devlead-sonnet", "reviewer", devlead]);
  res = await create(app, { name: "rev2", role: "reviewer", role_id: devlead, engine: "claude" });
  a = AgentSchema.parse(res.json());
  assert.deepEqual([a.name, a.role, a.role_id], ["rev2", "reviewer", devlead]);
  res = await create(app, { name: "rev3", role: "worker", role_id: devlead, engine: "claude" });
  assertError(res, 400, "bad_request", "права reviewer");
  res = await create(app, { name: "rev4", role_id: 9999, engine: "claude" });
  assertError(res, 400, "bad_request", "роли 9999 нет");
  res = await create(app, { role_id: devlead, engine: "claude" });
  assert.equal(res.statusCode, 400);
  res = await create(app, { role_id: devlead, engine: "claude", model: "claude-sonnet-5-5" });
  assertError(res, 409, "conflict");
});

test("правка role_id: права из роли, конфликт прав — 400, null снимает роль", async () => {
  const app = mkApp();
  const qa = roleIdOf(app, "qa");
  const techlead = roleIdOf(app, "techlead");
  const a = (await create(app, { name: "a", role: "reviewer", engine: "fake" })).json() as Agent;
  let res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { role_id: qa } });
  let p = AgentSchema.parse(res.json());
  assert.deepEqual([p.role, p.role_id], ["worker", qa]);
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { role: "lead" } });
  assertError(res, 400, "bad_request", "права worker");
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { role_id: techlead, role: "worker" } });
  assertError(res, 400, "bad_request", "права lead");
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { role_id: 9999 } });
  assertError(res, 400, "bad_request", "роли 9999 нет");
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { role_id: null } });
  p = AgentSchema.parse(res.json());
  assert.deepEqual([p.role, p.role_id], ["worker", undefined]);
  res = await app.inject({ method: "PATCH", url: "/api/agents/" + a.id, payload: { role: "lead" } });
  assert.equal(AgentSchema.parse(res.json()).role, "lead");
});

test("архив: DELETE убирает из списка, archived=1 показывает, restore возвращает; строка и запуски целы", async () => {
  const app = mkApp();
  const db = dbOf(app);
  const a = (await create(app, { name: "old", role: "worker", engine: "fake" })).json() as Agent;
  const b = (await create(app, { name: "keep", role: "worker", engine: "fake" })).json() as Agent;
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-arch-api" }), "2026-11-25 10:00");
  const r = insertRun(db, { project_id: p.id, task_id: "SPR-1-X-A", agent: "old", agent_id: a.id, role: "worker", engine: "fake", started: "2026-11-25 10:00:00" });
  finishRun(db, r.id, { finished: "2026-11-25 10:01:00", status: "ok", exit_code: 0, seconds: 60 });
  const runsBefore = listRuns(db, { projectId: p.id });
  const ratingsBefore = ratingRows(db, { days: 30, now: new Date("2026-11-26T12:00:00") });

  const del = await app.inject({ method: "DELETE", url: "/api/agents/" + a.id });
  assert.equal(del.statusCode, 200);
  const archived = AgentSchema.parse(del.json());
  assert.match(archived.archived_at!, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/agents" })).json<Agent[]>().map((x) => x.id), [b.id]);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/agents?archived=1" })).json<Agent[]>().map((x) => x.id), [a.id]);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/agents?archived=0" })).json<Agent[]>().map((x) => x.id), [b.id]);
  assert.equal((await app.inject({ method: "GET", url: "/api/agents/" + a.id })).statusCode, 200);
  // повторный DELETE не меняет время архивации
  assert.equal((await app.inject({ method: "DELETE", url: "/api/agents/" + a.id })).json<Agent>().archived_at, archived.archived_at);

  assert.deepEqual(listRuns(db, { projectId: p.id }), runsBefore);
  assert.deepEqual(ratingRows(db, { days: 30, now: new Date("2026-11-26T12:00:00") }), ratingsBefore);

  const back = await app.inject({ method: "POST", url: `/api/agents/${a.id}/restore` });
  assert.equal(back.statusCode, 200);
  assert.equal(AgentSchema.parse(back.json()).archived_at, undefined);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/agents" })).json<Agent[]>().map((x) => x.id), [a.id, b.id]);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/agents?archived=1" })).json(), []);
});

test("архив: неизвестный id — 404, занятый агент — 409, плохой archived — 400", async () => {
  const app = mkApp();
  const db = dbOf(app);
  assertError(await app.inject({ method: "DELETE", url: "/api/agents/999" }), 404, "not_found");
  assertError(await app.inject({ method: "DELETE", url: "/api/agents/abc" }), 404, "not_found");
  assertError(await app.inject({ method: "POST", url: "/api/agents/999/restore" }), 404, "not_found");
  assertError(await app.inject({ method: "GET", url: "/api/agents?archived=2" }), 400, "bad_request");
  assertError(await app.inject({ method: "GET", url: "/api/agents?archived=1&archived=0" }), 400, "bad_request");

  const a = (await create(app, { name: "busy", role: "worker", engine: "fake" })).json() as Agent;
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-arch-busy" }), "2026-11-25 10:00");
  const r = insertRun(db, { project_id: p.id, task_id: "SPR-1-X-A", agent: "busy", agent_id: a.id, role: "worker", engine: "fake", started: "2026-11-25 10:00:00" });
  assertError(await app.inject({ method: "DELETE", url: "/api/agents/" + a.id }), 409, "conflict", "сначала дождитесь или остановите");
  assert.equal(getAgent(db, a.id)!.archived_at, undefined);
  finishRun(db, r.id, { finished: "2026-11-25 10:01:00", status: "ok", exit_code: 0, seconds: 60 });
  assert.equal((await app.inject({ method: "DELETE", url: "/api/agents/" + a.id })).statusCode, 200);
});

test("архив: имя архивного агента занять нельзя — 409 при создании, пачке и готовом наборе", async () => {
  const app = mkApp();
  const a = (await create(app, { name: "old", role: "worker", engine: "fake" })).json() as Agent;
  await app.inject({ method: "DELETE", url: "/api/agents/" + a.id });
  assertError(await create(app, { name: "old", role: "worker", engine: "fake" }), 409, "conflict", "в архиве");

  const role = roleIdOf(app, "backend");
  const model = modelIdOf(app, "claude-opus-5-5");
  const first = (await batch(app, { role_id: role, models: [model] })).json<{ created: Agent[] }>().created[0]!;
  await app.inject({ method: "DELETE", url: "/api/agents/" + first.id });
  const again = await batch(app, { role_id: role, models: [model] });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json<{ created: Agent[] }>().created, []);
  assert.match(again.json<{ skipped: { reason: string }[] }>().skipped[0]!.reason, /в архиве/);
});

test("архив: установка готовых наборов не воскрешает и не пересоздаёт архивного агента", async () => {
  const app = mkApp();
  const first = (await app.inject({ method: "POST", url: "/api/agents/presets/install" })).json<{ created: Agent[] }>();
  assert.ok(first.created.length > 0);
  const gone = first.created[0]!;
  await app.inject({ method: "DELETE", url: "/api/agents/" + gone.id });
  const second = (await app.inject({ method: "POST", url: "/api/agents/presets/install" })).json<{ created: Agent[]; skipped: string[] }>();
  assert.deepEqual(second.created, []);
  assert.ok(second.skipped.includes(gone.name));
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/agents?archived=1" })).json<Agent[]>().map((x) => x.id), [gone.id]);
  assert.equal((await app.inject({ method: "GET", url: "/api/agents" })).json<Agent[]>().some((x) => x.id === gone.id), false);
  assert.equal(count(await app.inject({ method: "GET", url: "/api/agents/presets" }), gone.name), true);
  const one = await app.inject({ method: "POST", url: "/api/agents/presets/" + AGENT_PRESETS.find((p) => p.name === gone.name)!.key });
  assertError(one, 409, "conflict", "в архиве");
});

function count(res: { json(): unknown }, name: string): boolean {
  return (res.json() as { name: string; installed: boolean }[]).some((p) => p.name === name && p.installed);
}
