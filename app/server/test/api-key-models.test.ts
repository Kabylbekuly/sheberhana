import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApiErrorSchema,
  CreatePlanSchema,
  CreateProjectSchema,
  CreateTaskSchema,
  DEFAULT_ROUTING,
  EnginePingResultSchema,
  FallbackChainSchema,
  FallbackViewSchema,
  PassportDraftSchema,
  ProjectRoutingViewSchema,
  RoutingSettingsSchema,
  engineProvider,
} from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getRun, getUsage, listRuns } from "../src/db/runs.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import { resolveModel } from "../src/orchestra/team.ts";
import { createPlanner } from "../src/planning/planner.ts";

const TOKEN = "k".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const KEYED_CLAUDE_PRICE = { price_input: 3, price_output: 15, price_cache_read: 0.3, price_cache_write: 3.75 };
const KEYED_OTHER_PRICE = { price_input: 2, price_output: 10, price_cache_read: 0.2, price_cache_write: 2.5 };

const KEYED_CLAUDE = "claude-api-keyed";
const KEYED_CODEX = "codex-api-keyed";
const KEYED_AGY = "agy-api-keyed";
/** Модель подписки того же провайдера, что и claude-api: на claude-api её запуск ушёл бы в платный расход по ключу. */
const SUB_CLAUDE = "claude-sub-cli";
const SUB_DENY = `модель ${SUB_CLAUDE} — по подписке: на движке claude-api (по ключу API) не запускается`;

function seedKeyedModels(db: ReturnType<typeof openDb>): void {
  insertModel(db, { provider: engineProvider("claude-api"), model_id: KEYED_CLAUDE, connection: "api_key", ...KEYED_CLAUDE_PRICE });
  insertModel(db, { provider: engineProvider("claude"), model_id: SUB_CLAUDE, connection: "cli", ...KEYED_CLAUDE_PRICE });
  insertModel(db, { provider: engineProvider("codex"), model_id: KEYED_CODEX, connection: "api_key", ...KEYED_OTHER_PRICE });
  insertModel(db, { provider: engineProvider("antigravity"), model_id: KEYED_AGY, connection: "api_key", ...KEYED_OTHER_PRICE });
}

async function mkRepo(): Promise<{ root: string; repo: string }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-key-models-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\nСервис для проверки моделей по ключу API.\n");
  fs.writeFileSync(path.join(repo, "shared.txt"), "ok\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  return { root, repo };
}

function spyAdapter(name: string, inner: EngineAdapter, jobs: EngineJob[]): EngineAdapter {
  return {
    name,
    probe: async () => ({ installed: true, version: "fake-api" }),
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      for await (const e of inner.run(job)) yield e;
    },
  };
}

/** Обёртка над fake как адаптер claude-api: отдаёт cost_usd: 0 и модель задачи, чтобы цену считал priceUsage по каталогу. */
function zeroCostAdapter(
  name: string,
  inner: EngineAdapter,
  jobs: EngineJob[],
  tokens: { input: number; output: number; cache_read: number; cache_write: number },
): EngineAdapter {
  return {
    name,
    probe: async () => ({ installed: true, version: "fake-api" }),
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      for await (const e of inner.run(job)) {
        yield e.type === "usage" ? { ...e, ...tokens, cost_usd: 0, model: job.model ?? e.model } : e;
      }
    },
  };
}

function until(cond: () => boolean, ms = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > ms) return reject(new Error("timeout"));
      setTimeout(tick, 15);
    };
    tick();
  });
}

test("routing: правило hard → claude-api + api_key сохраняется, а на подписочных движках — 400", async (t) => {
  const db = openDb(":memory:");
  seedKeyedModels(db);
  const project = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-key-routing" }), "2026-12-02 08:00");
  const fake = createFakeAdapter();
  const app = buildApp({
    db,
    token: TOKEN,
    version: "t",
    engines: { claude: fake, "claude-api": fake, codex: fake, antigravity: fake },
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const put = (url: string, payload: unknown) =>
    app.inject({ method: "PUT", url, headers: AUTH, payload: payload as Record<string, unknown> });

  // глобальное правило на claude-api принимается
  const okGlobal = {
    rules: { ...DEFAULT_ROUTING.rules, hard: { engine: "claude-api", model: KEYED_CLAUDE } },
    escalate_after: DEFAULT_ROUTING.escalate_after,
  };
  let res = await put("/api/routing", okGlobal);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(RoutingSettingsSchema.parse(res.json()), okGlobal);

  // правило проекта на claude-api принимается
  const okProj = { rules: { easy: null, normal: null, hard: { engine: "claude-api", model: KEYED_CLAUDE } }, escalate_after: null };
  res = await put(`/api/projects/${project.id}/routing`, okProj);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(ProjectRoutingViewSchema.parse(res.json()).override, okProj);

  // на подписочных движках — 400 с понятным текстом, настройки не меняются
  for (const [engine, model] of [
    ["claude", KEYED_CLAUDE],
    ["codex", KEYED_CODEX],
    ["antigravity", KEYED_AGY],
  ] as const) {
    const bad = await put("/api/routing", {
      ...okGlobal,
      rules: { ...okGlobal.rules, hard: { engine, model } },
    });
    assert.equal(bad.statusCode, 400, `${engine}: ${bad.body}`);
    const err = ApiErrorSchema.parse(bad.json());
    assert.equal(err.error, "bad_request");
    assert.equal(err.message, `модель ${model} — по ключу API: только на движке claude-api`);
  }
  const stored = await app.inject({ method: "GET", url: "/api/routing", headers: AUTH });
  assert.deepEqual(RoutingSettingsSchema.parse(stored.json()), okGlobal);
});

test("fallback: звено claude-api + api_key сохраняется (общее и проекта), на claude — 400", async (t) => {
  const db = openDb(":memory:");
  seedKeyedModels(db);
  const project = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-key-fb" }), "2026-12-02 08:00");
  const fake = createFakeAdapter();
  const app = buildApp({
    db,
    token: TOKEN,
    version: "t",
    engines: { claude: fake, "claude-api": fake, codex: fake },
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const put = (url: string, payload: unknown) =>
    app.inject({ method: "PUT", url, headers: AUTH, payload: payload as Record<string, unknown> });

  const chain = { links: [{ engine: "claude" }, { engine: "claude-api", model: KEYED_CLAUDE }], retries: 2 };
  let res = await put("/api/fallback", chain);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(FallbackChainSchema.parse(res.json()), chain);

  res = await put(`/api/projects/${project.id}/fallback`, {
    links: [{ engine: "claude-api", model: KEYED_CLAUDE }],
    retries: 1,
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(FallbackViewSchema.parse(res.json()).project.links, [{ engine: "claude-api", model: KEYED_CLAUDE }]);

  const bad = await put("/api/fallback", {
    links: [{ engine: "claude", model: KEYED_CLAUDE }],
    retries: 1,
  });
  assert.equal(bad.statusCode, 400, bad.body);
  const err = ApiErrorSchema.parse(bad.json());
  assert.equal(err.error, "bad_request");
  assert.equal(err.message, `звено 1: модель ${KEYED_CLAUDE} — по ключу API: только на движке claude-api`);
  const stored = await app.inject({ method: "GET", url: "/api/fallback", headers: AUTH });
  assert.deepEqual(FallbackChainSchema.parse(stored.json()), chain);

  // подписочная модель на claude-api — 400 и в общей цепочке, и в цепочке проекта; ничего не сохраняется
  const subOnKey = { links: [{ engine: "claude" }, { engine: "claude-api", model: SUB_CLAUDE }], retries: 1 };
  const subGlobal = await put("/api/fallback", subOnKey);
  assert.equal(subGlobal.statusCode, 400, subGlobal.body);
  assert.equal(ApiErrorSchema.parse(subGlobal.json()).message, `звено 2: ${SUB_DENY}`);
  const subProj = await put(`/api/projects/${project.id}/fallback`, subOnKey);
  assert.equal(subProj.statusCode, 400, subProj.body);
  assert.equal(ApiErrorSchema.parse(subProj.json()).message, `звено 2: ${SUB_DENY}`);
  const view = await app.inject({ method: "GET", url: `/api/projects/${project.id}/fallback`, headers: AUTH });
  const fbView = FallbackViewSchema.parse(view.json());
  assert.deepEqual(fbView.global, chain);
  assert.deepEqual(fbView.project?.links, [{ engine: "claude-api", model: KEYED_CLAUDE }]);
});

test("ping: api_key-модель пингуется на claude-api и отклоняется без запуска на claude", async (t) => {
  const db = openDb(":memory:");
  seedKeyedModels(db);
  const claudeJobs: EngineJob[] = [];
  const apiJobs: EngineJob[] = [];
  const app = buildApp({
    db,
    token: TOKEN,
    version: "t",
    engines: {
      claude: spyAdapter("claude", createFakeAdapter(), claudeJobs),
      "claude-api": spyAdapter("claude-api", createFakeAdapter(), apiJobs),
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const okRes = await app.inject({
    method: "POST",
    url: "/api/engines/claude-api/ping",
    headers: AUTH,
    payload: { model: KEYED_CLAUDE },
  });
  assert.equal(okRes.statusCode, 200, okRes.body);
  const okPing = EnginePingResultSchema.parse(okRes.json());
  assert.equal(okPing.ok, true);
  assert.equal(okPing.model, KEYED_CLAUDE);
  assert.equal(apiJobs.length, 1);
  assert.equal(apiJobs[0]!.model, KEYED_CLAUDE);

  const badRes = await app.inject({
    method: "POST",
    url: "/api/engines/claude/ping",
    headers: AUTH,
    payload: { model: KEYED_CLAUDE },
  });
  assert.equal(badRes.statusCode, 200, badRes.body);
  const badPing = EnginePingResultSchema.parse(badRes.json());
  assert.equal(badPing.ok, false);
  assert.equal(badPing.message, `модель ${KEYED_CLAUDE} — по ключу API: только на движке claude-api`);
  assert.equal(claudeJobs.length, 0);

  // подписочная модель на claude-api — отказ без запуска адаптера
  const subRes = await app.inject({
    method: "POST",
    url: "/api/engines/claude-api/ping",
    headers: AUTH,
    payload: { model: SUB_CLAUDE },
  });
  assert.equal(subRes.statusCode, 200, subRes.body);
  const subPing = EnginePingResultSchema.parse(subRes.json());
  assert.equal(subPing.ok, false);
  assert.equal(subPing.message, SUB_DENY);
  assert.equal(apiJobs.length, 1);
});

test("агент: на claude-api с api_key-моделью запускается, расход считается по каталогу; на claude — 400", async (t) => {
  const { root, repo } = await mkRepo();
  const db = openDb(":memory:");
  seedKeyedModels(db);
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }),
    "2026-12-02 08:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const apiJobs: EngineJob[] = [];
  const claudeJobs: EngineJob[] = [];
  // (10000*3 + 5000*15 + 2200*0.3 + 4000*3.75) / 1e6 = 0.12066 -> округление priceUsage до 4 знаков: 0.1207
  const apiTokens = { input: 10_000, output: 5_000, cache_read: 2_200, cache_write: 4_000 };
  const engines = {
    claude: spyAdapter("claude", createFakeAdapter({ delayMs: 5 }), claudeJobs),
    "claude-api": zeroCostAdapter("claude-api", createFakeAdapter({ delayMs: 5 }), apiJobs, apiTokens),
  };
  const app = buildApp({ db, token: TOKEN, version: "t", bus, engines, pollMs: 15 });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  board.create(project.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-KEYED", title: "ok", scope: ["src/a/"] }));

  const onSub = insertAgent(db, {
    name: "sub-keyed",
    role: "worker",
    engine: "claude",
    model: KEYED_CLAUDE,
    allowed_commands: [],
  });
  const badRes = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/runners/agent`,
    headers: AUTH,
    payload: { agent_id: onSub.id },
  });
  assert.equal(badRes.statusCode, 400, badRes.body);
  assert.equal(ApiErrorSchema.parse(badRes.json()).message, `модель ${KEYED_CLAUDE} — по ключу API: только на движке claude-api`);
  assert.equal(claudeJobs.length, 0);

  const onApi = insertAgent(db, {
    name: "api-keyed",
    role: "worker",
    engine: "claude-api",
    model: KEYED_CLAUDE,
    allowed_commands: [],
  });
  const okRes = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/runners/agent`,
    headers: AUTH,
    payload: { agent_id: onApi.id },
  });
  assert.equal(okRes.statusCode, 201, okRes.body);

  await until(
    () =>
      listRuns(db, { projectId: project.id }).some((r) => r.status === "ok") &&
      listEvents(db, project.id, "SPR-1-SERVER-KEYED").some((e) => e.kind === "usage"),
  );
  assert.ok(apiJobs.length >= 1);
  assert.equal(apiJobs[0]!.model, KEYED_CLAUDE);
  const run = listRuns(db, { projectId: project.id })[0]!;
  assert.equal(run.engine, "claude-api");
  assert.equal(run.model, KEYED_CLAUDE);
  // адаптер claude-api отдаёт cost_usd: 0, поэтому расход должен считаться по ценам каталога (priceUsage)
  const usage = getUsage(db, run.id);
  assert.ok(usage);
  assert.equal(usage.cost_source, "catalog");
  assert.equal(usage.cost_usd, 0.1207);
  const task = getTask(db, project.id, "SPR-1-SERVER-KEYED");
  assert.ok(task);
  assert.equal(task.cost, 0.12);
  const usageEv = listEvents(db, project.id, "SPR-1-SERVER-KEYED").find((e) => e.kind === "usage");
  assert.ok(usageEv && usageEv.text.includes("по каталогу"), usageEv?.text);
});

test("planner: план на claude-api + api_key запускается, на claude — bad_request", async (t) => {
  const { root, repo } = await mkRepo();
  const db = openDb(":memory:");
  seedKeyedModels(db);
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }),
    "2026-12-02 08:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const apiJobs: EngineJob[] = [];
  const planner = createPlanner({
    db,
    board,
    bus,
    engines: {
      claude: createFakeAdapter({ delayMs: 5 }),
      "claude-api": spyAdapter("claude-api", createFakeAdapter({ delayMs: 5 }), apiJobs),
    },
    plansDir: path.join(root, "plans"),
    logsDir: path.join(root, "logs"),
  });
  t.after(async () => {
    await planner.stopAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await assert.rejects(
    planner.start(project.id, CreatePlanSchema.parse({ goal: "x", engine: "claude", model: KEYED_CLAUDE })),
    (e: unknown) => {
      assert.ok(e instanceof BoardError);
      assert.equal(e.code, "bad_request");
      assert.equal(e.message, `модель ${KEYED_CLAUDE} — по ключу API: только на движке claude-api`);
      return true;
    },
  );

  // подписочная модель на claude-api — bad_request, адаптер не вызывается
  await assert.rejects(
    planner.start(project.id, CreatePlanSchema.parse({ goal: "x", engine: "claude-api", model: SUB_CLAUDE })),
    (e: unknown) => {
      assert.ok(e instanceof BoardError);
      assert.equal(e.code, "bad_request");
      assert.equal(e.message, SUB_DENY);
      return true;
    },
  );
  await planner.idle();
  assert.equal(apiJobs.length, 0);

  const plan = await planner.start(
    project.id,
    CreatePlanSchema.parse({ goal: "FAKE_PLAN_EMPTY", engine: "claude-api", model: KEYED_CLAUDE }),
  );
  await planner.idle();
  assert.equal(plan.engine, "claude-api");
  assert.equal(plan.model, KEYED_CLAUDE);
  assert.equal(apiJobs.length, 1);
  assert.equal(apiJobs[0]!.model, KEYED_CLAUDE);
  assert.equal(getRun(db, plan.run_id!)?.engine, "claude-api");
});

test("passport: черновик на claude-api + api_key работает, на claude — 400", async (t) => {
  const { root, repo } = await mkRepo();
  const db = openDb(":memory:");
  seedKeyedModels(db);
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }),
    "2026-12-02 08:00",
  );
  const draftJson = JSON.stringify({ description: { value: "Демо", why: "README" } });
  const apiJobs: EngineJob[] = [];
  const replyAdapter: EngineAdapter = {
    name: "claude-api",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      apiJobs.push(job);
      yield { type: "text", text: "```json\n" + draftJson + "\n```" };
      yield { type: "usage", status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0, model: KEYED_CLAUDE };
      yield { type: "end", exit_code: 0 };
    },
  };
  const app = buildApp({
    db,
    token: TOKEN,
    version: "t",
    engines: { claude: createFakeAdapter(), "claude-api": replyAdapter },
  });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const badRes = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/passport/draft`,
    headers: AUTH,
    payload: { engine: "claude", model: KEYED_CLAUDE },
  });
  assert.equal(badRes.statusCode, 400, badRes.body);
  assert.equal(ApiErrorSchema.parse(badRes.json()).message, `модель ${KEYED_CLAUDE} — по ключу API: только на движке claude-api`);

  // подписочная модель на claude-api — 400, адаптер claude-api не вызывается
  const subRes = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/passport/draft`,
    headers: AUTH,
    payload: { engine: "claude-api", model: SUB_CLAUDE },
  });
  assert.equal(subRes.statusCode, 400, subRes.body);
  assert.equal(ApiErrorSchema.parse(subRes.json()).message, SUB_DENY);
  assert.equal(apiJobs.length, 0);

  const okRes = await app.inject({
    method: "POST",
    url: `/api/projects/${project.id}/passport/draft`,
    headers: AUTH,
    payload: { engine: "claude-api", model: KEYED_CLAUDE },
  });
  assert.equal(okRes.statusCode, 200, okRes.body);
  const draft = PassportDraftSchema.parse(okRes.json());
  assert.equal(draft.engine, "claude-api");
  assert.equal(draft.model, KEYED_CLAUDE);
  assert.equal(apiJobs.length, 1);
  assert.equal(apiJobs[0]!.model, KEYED_CLAUDE);
});

test("orchestra team resolveModel: api_key принимается на claude-api и отклоняется на подписочных движках", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  seedKeyedModels(db);

  const ok = resolveModel(db, "claude-api", KEYED_CLAUDE);
  assert.equal(ok.model_id, KEYED_CLAUDE);
  assert.equal(ok.connection, "api_key");

  for (const [engine, model] of [
    ["claude", KEYED_CLAUDE],
    ["codex", KEYED_CODEX],
    ["antigravity", KEYED_AGY],
  ] as const) {
    assert.throws(
      () => resolveModel(db, engine, model),
      (e: unknown) => {
        assert.ok(e instanceof BoardError);
        assert.equal(e.code, "bad_request");
        assert.equal(e.message, `модель ${model} — по ключу API: только на движке claude-api`);
        return true;
      },
    );
  }

  // подписочная модель: на claude принимается, на claude-api — отказ
  assert.equal(resolveModel(db, "claude", SUB_CLAUDE).model_id, SUB_CLAUDE);
  assert.throws(
    () => resolveModel(db, "claude-api", SUB_CLAUDE),
    (e: unknown) => {
      assert.ok(e instanceof BoardError);
      assert.equal(e.code, "bad_request");
      assert.equal(e.message, SUB_DENY);
      return true;
    },
  );
});
