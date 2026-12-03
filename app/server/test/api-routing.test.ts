import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  ComplexityEstimateSchema,
  ComplexityUsageSchema,
  CreateProjectSchema,
  DEFAULT_ROUTING,
  ProjectRoutingViewSchema,
  RoutingSettingsSchema,
  engineProvider,
} from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { insertModel } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function mk() {
  const db = openDb(":memory:");
  insertModel(db, {
    provider: engineProvider("claude"),
    model_id: "claude-keyed",
    connection: "api_key",
    price_input: 0,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  insertModel(db, {
    provider: engineProvider("claude-api"),
    model_id: "claude-sub",
    connection: "cli",
    price_input: 0,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  const project = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-routing-p" }), "2026-01-01 00:00");
  const fake = createFakeAdapter();
  const app = buildApp({ db, token: TOKEN, version: "t", engines: { claude: fake, "claude-api": fake } });
  return { app, project };
}

type App = ReturnType<typeof mk>["app"];

function put(app: App, url: string, payload: unknown) {
  return app.inject({ method: "PUT", url, headers: AUTH, payload: payload as Record<string, unknown> });
}

function get(app: App, url: string) {
  return app.inject({ method: "GET", url, headers: AUTH });
}

function assertBad(res: { statusCode: number; body: string }, code: number, text: string): void {
  assert.equal(res.statusCode, code);
  const e = ApiErrorSchema.parse(JSON.parse(res.body));
  assert.match(e.message, new RegExp(text));
}

test("общие правила: по умолчанию, запись и чтение", async () => {
  const { app } = mk();
  const res = await get(app, "/api/routing");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(RoutingSettingsSchema.parse(res.json()), DEFAULT_ROUTING);

  const next = {
    rules: { easy: null, normal: { engine: "claude", model: "claude-opus-5-5" }, hard: DEFAULT_ROUTING.rules.hard },
    escalate_after: 3,
  };
  const saved = await put(app, "/api/routing", next);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json(), next);
  assert.deepEqual((await get(app, "/api/routing")).json(), next);
});

test("неверное правило — 400 по-русски, ничего не сохраняется", async () => {
  const { app } = mk();
  const rules = DEFAULT_ROUTING.rules;
  let res = await put(app, "/api/routing", { ...DEFAULT_ROUTING, rules: { ...rules, easy: { engine: "nope", model: "x" } } });
  assertBad(res, 400, "Движка nope нет в сервисе");
  res = await put(app, "/api/routing", { ...DEFAULT_ROUTING, rules: { ...rules, easy: { engine: "claude", model: "zzz" } } });
  assertBad(res, 400, "Модели zzz для движка claude нет в каталоге");
  res = await put(app, "/api/routing", {
    escalate_after: 5,
    rules: { ...rules, hard: { engine: "claude", model: "claude-keyed" } },
  });
  assertBad(res, 400, "модель claude-keyed — по ключу API: только на движке claude-api");
  assert.deepEqual((await get(app, "/api/routing")).json(), DEFAULT_ROUTING);
});

test("правила проекта и effective", async () => {
  const { app, project } = mk();
  const url = `/api/projects/${project.id}/routing`;
  let view = ProjectRoutingViewSchema.parse((await get(app, url)).json());
  assert.equal(view.project_id, project.id);
  assert.equal(view.override.escalate_after, null);
  assert.equal(view.effective.rules.easy.from, "global");

  const override = {
    rules: { easy: null, normal: { engine: "claude", model: "claude-opus-5-5" }, hard: null },
    escalate_after: 1,
  };
  const res = await put(app, url, override);
  assert.equal(res.statusCode, 200);
  view = ProjectRoutingViewSchema.parse(res.json());
  assert.deepEqual(view.override, override);
  assert.equal(view.effective.rules.normal.from, "project");
  assert.deepEqual(view.effective.rules.normal.rule, override.rules.normal);
  assert.equal(view.effective.rules.hard.from, "global");
  assert.equal(view.effective.escalate_after, 1);
  assert.equal(view.effective.escalate_from, "project");

  const bad = await put(app, url, { ...override, rules: { ...override.rules, easy: { engine: "claude", model: "zzz" } } });
  assertBad(bad, 400, "нет в каталоге");
  assert.deepEqual(ProjectRoutingViewSchema.parse((await get(app, url)).json()).override, override);
});

test("модель подписки на claude-api — 400 в общих правилах и в правилах проекта; api_key-модель там же сохраняется", async () => {
  const { app, project } = mk();
  const rules = DEFAULT_ROUTING.rules;
  const sub = { engine: "claude-api", model: "claude-sub" };
  let res = await put(app, "/api/routing", { escalate_after: 5, rules: { ...rules, hard: sub } });
  assertBad(res, 400, "модель claude-sub — по подписке: на движке claude-api \\(по ключу API\\) не запускается");
  assert.deepEqual((await get(app, "/api/routing")).json(), DEFAULT_ROUTING);

  const url = `/api/projects/${project.id}/routing`;
  const before = ProjectRoutingViewSchema.parse((await get(app, url)).json()).override;
  res = await put(app, url, { rules: { easy: null, normal: null, hard: sub }, escalate_after: null });
  assertBad(res, 400, "модель claude-sub — по подписке: на движке claude-api \\(по ключу API\\) не запускается");
  assert.deepEqual(ProjectRoutingViewSchema.parse((await get(app, url)).json()).override, before);

  // та же схема с api_key-моделью проходит — отказ выше именно из-за способа подключения
  const keyed = { engine: "claude-api", model: "claude-keyed" };
  res = await put(app, "/api/routing", { escalate_after: 5, rules: { ...rules, hard: keyed } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(RoutingSettingsSchema.parse(res.json()).rules.hard, keyed);
});

test("чужой проект — 404", async () => {
  const { app } = mk();
  const empty = { rules: { easy: null, normal: null, hard: null }, escalate_after: null };
  assert.equal((await get(app, "/api/projects/999/routing")).statusCode, 404);
  assert.equal((await put(app, "/api/projects/999/routing", empty)).statusCode, 404);
  assert.equal((await get(app, "/api/projects/abc/routing")).statusCode, 404);
});

test("оценка сложности", async () => {
  const { app } = mk();
  const res = await app.inject({ method: "POST", url: "/api/routing/estimate", headers: AUTH, payload: { title: "Опечатка в README" } });
  assert.equal(res.statusCode, 200);
  ComplexityEstimateSchema.parse(res.json());
  const bad = await app.inject({ method: "POST", url: "/api/routing/estimate", headers: AUTH, payload: {} });
  assert.equal(bad.statusCode, 400);
});

test("отчёт по сложности: форма и фильтр проекта", async () => {
  const { app, project } = mk();
  const all = ComplexityUsageSchema.parse((await get(app, "/api/usage/complexity")).json());
  assert.equal(all.rows.length, 3);
  const one = await get(app, `/api/usage/complexity?project=${project.id}`);
  assert.equal(one.statusCode, 200);
  ComplexityUsageSchema.parse(one.json());
  assert.equal((await get(app, "/api/usage/complexity?project=999")).statusCode, 404);
  assert.equal((await get(app, "/api/usage/complexity?project=abc")).statusCode, 404);
});

test("без токена — 401", async () => {
  const { app } = mk();
  for (const url of ["/api/routing", "/api/projects/1/routing", "/api/usage/complexity"]) {
    assert.equal((await app.inject({ url })).statusCode, 401);
  }
  assert.equal((await app.inject({ method: "POST", url: "/api/routing/estimate", payload: { title: "x" } })).statusCode, 401);
});
