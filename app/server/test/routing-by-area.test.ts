import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  ProjectRoutingViewSchema,
  RoutingSettingsSchema,
  engineProvider,
} from "@sheberhana/shared";
import type { ByArea, RoutingRules } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { insertModel } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { chooseModel } from "../src/routing/choose.ts";
import type { ChoiceInput } from "../src/routing/choose.ts";
import { escalate } from "../src/routing/escalate.ts";
import type { HistoryItem } from "../src/routing/escalate.ts";

const NONE: RoutingRules = { easy: null, normal: null, hard: null };
const OPUS = { engine: "claude", model: "claude-opus-5-5" };
const SONNET = { engine: "claude", model: "claude-sonnet-5-5" };
const HAIKU = { engine: "claude", model: "claude-haiku-5-5" };

function input(over: Partial<ChoiceInput> = {}): ChoiceInput {
  return { task: {}, runnerEngine: "claude", base: "normal", level: "normal", project: NONE, global: NONE, area: "WEB", ...over };
}

test("область в проекте главнее области общей и сложности; причина записана", () => {
  const c = chooseModel(
    input({
      project: { ...NONE, normal: OPUS },
      global: { ...NONE, normal: HAIKU },
      projectByArea: { WEB: SONNET },
      globalByArea: { WEB: HAIKU },
    }),
  );
  assert.deepEqual([c.engine, c.model, c.source], ["claude", "claude-sonnet-5-5", "project_rule"]);
  assert.equal(c.reason, "правило области WEB (проект): claude-sonnet-5-5");
});

test("область общая главнее сложности проекта", () => {
  const c = chooseModel(input({ project: { ...NONE, normal: OPUS }, globalByArea: { WEB: HAIKU } }));
  assert.deepEqual([c.model, c.source], ["claude-haiku-5-5", "global_rule"]);
  assert.equal(c.reason, "правило области WEB (общее): claude-haiku-5-5");
});

test("агент и задача главнее области; другая область не подходит; регистр области не важен", () => {
  const byArea: ByArea = { WEB: SONNET };
  assert.equal(chooseModel(input({ agent: { engine: "claude", model: "a" }, projectByArea: byArea })).source, "agent");
  assert.equal(chooseModel(input({ task: { model: "t" }, projectByArea: byArea })).model, "t");
  const other = chooseModel(input({ area: "SERVER", project: { ...NONE, normal: OPUS }, projectByArea: byArea }));
  assert.equal(other.model, "claude-opus-5-5");
  assert.equal(chooseModel(input({ area: "web", projectByArea: byArea })).model, "claude-sonnet-5-5");
  assert.equal(chooseModel(input({ area: undefined, projectByArea: byArea })).source, "engine_default");
});

test("правило области с другим движком пропускается, причина видна", () => {
  const gem = { engine: "gemini", model: "g-pro" };
  const c = chooseModel(input({ projectByArea: { WEB: gem }, project: { ...NONE, normal: OPUS } }));
  assert.equal(c.model, "claude-opus-5-5");
  const d = chooseModel(input({ projectByArea: { WEB: gem } }));
  assert.equal(d.source, "engine_default");
  assert.equal(
    d.reason,
    "модель движка claude по умолчанию: правило области WEB (проект) для gemini пропущено: движок запуска claude",
  );
  // проектное с чужим движком — берётся общее той же области
  const g = chooseModel(input({ projectByArea: { WEB: gem }, globalByArea: { WEB: HAIKU } }));
  assert.deepEqual([g.model, g.source], ["claude-haiku-5-5", "global_rule"]);
});

test("повышенный уровень обходит правило области, причина это показывает", () => {
  const c = chooseModel(
    input({ base: "easy", level: "hard", project: { ...NONE, hard: OPUS }, projectByArea: { WEB: HAIKU } }),
  );
  assert.equal(c.model, "claude-opus-5-5");
  assert.equal(c.reason, "правило проекта: сложная → claude-opus-5-5 (повышено с «лёгкая»; правило области WEB не применено)");
  // без правила области этой задачи — причина прежняя
  const d = chooseModel(input({ base: "easy", level: "hard", project: { ...NONE, hard: OPUS }, projectByArea: { SERVER: HAIKU } }));
  assert.equal(d.reason, "правило проекта: сложная → claude-opus-5-5 (повышено с «лёгкая»)");
  // уровень не повышен — правило области работает
  assert.equal(chooseModel(input({ projectByArea: { WEB: HAIKU }, base: "hard", level: "hard" })).model, "claude-haiku-5-5");
});

test("без by_area выбор прежний (пустая таблица тоже)", () => {
  const base = input({ project: { ...NONE, normal: OPUS }, global: { ...NONE, normal: HAIKU } });
  const want = chooseModel(base);
  assert.equal(want.reason, "правило проекта: обычная → claude-opus-5-5");
  assert.deepEqual(chooseModel({ ...base, projectByArea: {}, globalByArea: {} }), want);
  assert.deepEqual(chooseModel({ ...base, area: undefined }), want);
  assert.equal(chooseModel(input()).reason, "модель движка claude по умолчанию: нет правила для уровня «обычная»");
});

test("запуск по правилу области идёт в серию неудач: повышение работает", () => {
  const c = chooseModel(input({ base: "easy", level: "easy", projectByArea: { WEB: HAIKU } }));
  assert.equal(c.level, "easy");
  const attempt = (run_id: number): HistoryItem => ({
    type: "attempt",
    attempt: { run_id, source: c.source, level: c.level ?? null, outcome: "failed", reasons: ["возврат"] },
  });
  assert.equal(escalate("easy", [attempt(1), attempt(2)], 2).level, "normal");
});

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
  const project = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-by-area-p" }), "2026-01-01 00:00");
  const app = buildApp({ db, token: "t".repeat(64), version: "t", engines: { claude: createFakeAdapter() } });
  return { app, project };
}

const AUTH = { authorization: `Bearer ${"t".repeat(64)}` };

test("API: общие правила — by_area сохраняется, приводится к верхнему регистру, без поля остаётся", async () => {
  const { app } = mk();
  const before = RoutingSettingsSchema.parse((await app.inject({ method: "GET", url: "/api/routing", headers: AUTH })).json());
  assert.equal(before.by_area, undefined);
  const put = (payload: unknown) => app.inject({ method: "PUT", url: "/api/routing", headers: AUTH, payload: payload as Record<string, unknown> });

  const res = await put({ ...before, by_area: { web: OPUS } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(RoutingSettingsSchema.parse(res.json()).by_area, { WEB: OPUS });

  // тело без by_area таблицу не стирает; пустая — очищает
  assert.deepEqual(RoutingSettingsSchema.parse((await put(before)).json()).by_area, { WEB: OPUS });
  assert.deepEqual(RoutingSettingsSchema.parse((await put({ ...before, by_area: {} })).json()).by_area, {});

  // модель не из каталога и модель по ключу на движке подписки — 400, ничего не сохраняется
  const bad = await put({ ...before, by_area: { WEB: { engine: "claude", model: "nope" } } });
  assert.equal(bad.statusCode, 400);
  assert.equal(ApiErrorSchema.parse(bad.json()).error, "bad_request");
  const keyed = await put({ ...before, by_area: { WEB: { engine: "claude", model: "claude-keyed" } } });
  assert.equal(keyed.statusCode, 400);
  const nogine = await put({ ...before, by_area: { WEB: { engine: "zzz", model: "m" } } });
  assert.equal(nogine.statusCode, 400);
  assert.deepEqual(RoutingSettingsSchema.parse((await app.inject({ method: "GET", url: "/api/routing", headers: AUTH })).json()).by_area, {});
});

test("API: правила проекта — by_area и итоговый вид (проект поверх общих)", async () => {
  const { app, project } = mk();
  const url = `/api/projects/${project.id}/routing`;
  const g = RoutingSettingsSchema.parse((await app.inject({ method: "GET", url: "/api/routing", headers: AUTH })).json());
  await app.inject({ method: "PUT", url: "/api/routing", headers: AUTH, payload: { ...g, by_area: { WEB: OPUS, DOCS: OPUS } } });

  const v0 = ProjectRoutingViewSchema.parse((await app.inject({ method: "GET", url, headers: AUTH })).json());
  assert.equal(v0.override.by_area, undefined);
  const gem = { engine: "antigravity", model: "gemini-4-neon-high" };
  assert.deepEqual(v0.effective.by_area, {
    TEXT: { rule: gem, from: "global" },
    MARKETING: { rule: gem, from: "global" },
    WEB: { rule: OPUS, from: "global" },
    DOCS: { rule: OPUS, from: "global" },
  });

  const own = { rules: v0.override.rules, escalate_after: null, by_area: { docs: OPUS } };
  const res = await app.inject({ method: "PUT", url, headers: AUTH, payload: own });
  assert.equal(res.statusCode, 200);
  const v = ProjectRoutingViewSchema.parse(res.json());
  assert.deepEqual(v.override.by_area, { DOCS: OPUS });
  assert.equal(v.effective.by_area?.["DOCS"]?.from, "project");
  assert.equal(v.effective.by_area?.["WEB"]?.from, "global");

  // без by_area в теле — прежняя таблица проекта
  const keep = ProjectRoutingViewSchema.parse(
    (await app.inject({ method: "PUT", url, headers: AUTH, payload: { rules: own.rules, escalate_after: null } })).json(),
  );
  assert.deepEqual(keep.override.by_area, { DOCS: OPUS });

  const bad = await app.inject({ method: "PUT", url, headers: AUTH, payload: { ...own, by_area: { WEB: { engine: "claude", model: "nope" } } } });
  assert.equal(bad.statusCode, 400);
});
