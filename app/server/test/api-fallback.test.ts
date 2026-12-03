import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  DEFAULT_FALLBACK,
  EMPTY_PROJECT_FALLBACK,
  FallbackChainSchema,
  FallbackViewSchema,
  engineProvider,
} from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertModel } from "../src/db/agents.ts";
import { insertPairSession } from "../src/db/pair.ts";
import { insertProject } from "../src/db/projects.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { SESSION_COOKIE } from "../src/token.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function mk(t: { after: (fn: () => void) => void }) {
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
    provider: engineProvider("codex"),
    model_id: "gpt-5-codex",
    connection: "cli",
    price_input: 0,
    price_output: 0,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-fallback-p" }),
    "2026-01-01 00:00",
  );
  const app = buildApp({
    db,
    token: TOKEN,
    version: "t",
    engines: { claude: createFakeAdapter(), codex: createFakeAdapter() },
  });
  t.after(() => app.close());
  return { app, db, project };
}

type App = ReturnType<typeof mk>["app"];

function get(app: App, url: string) {
  return app.inject({ method: "GET", url, headers: AUTH });
}

function put(app: App, url: string, payload: unknown) {
  return app.inject({ method: "PUT", url, headers: AUTH, payload: payload as Record<string, unknown> });
}

function assertApiError(
  res: { statusCode: number; body: string },
  status: number,
  error: string,
  message: RegExp,
): void {
  assert.equal(res.statusCode, status);
  const parsed = ApiErrorSchema.parse(JSON.parse(res.body));
  assert.equal(parsed.error, error);
  assert.match(parsed.message, message);
}

test("общая цепочка: умолчание, сохранение (с моделью и без) и чтение", async (t) => {
  const { app } = mk(t);
  const def = await get(app, "/api/fallback");
  assert.equal(def.statusCode, 200);
  assert.deepEqual(FallbackChainSchema.parse(def.json()), DEFAULT_FALLBACK);

  const next = {
    links: [
      { engine: "claude", model: "claude-sonnet-5-5" },
      { engine: "codex" },
      { engine: "codex", model: "gpt-5-codex" },
    ],
    retries: 2,
  };
  const saved = await put(app, "/api/fallback", next);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(FallbackChainSchema.parse(saved.json()), next);
  assert.deepEqual(FallbackChainSchema.parse((await get(app, "/api/fallback")).json()), next);
});

test("цепочка проекта: наследование, своя цепочка, частичное переопределение и сброс в null", async (t) => {
  const { app, project } = mk(t);
  const url = `/api/projects/${project.id}/fallback`;

  const globalChain = {
    links: [{ engine: "claude", model: "claude-sonnet-5-5" }, { engine: "codex" }],
    retries: 2,
  };
  assert.equal((await put(app, "/api/fallback", globalChain)).statusCode, 200);

  // Сначала наследует общую цепочку
  let res = await get(app, url);
  assert.equal(res.statusCode, 200);
  let view = FallbackViewSchema.parse(res.json());
  assert.deepEqual(view, {
    project: EMPTY_PROJECT_FALLBACK,
    global: globalChain,
    effective: globalChain,
    from: "global",
  });

  // Своя цепочка проекта
  const own = {
    links: [{ engine: "codex", model: "gpt-5-codex" }, { engine: "claude" }],
    retries: 3,
  };
  res = await put(app, url, own);
  assert.equal(res.statusCode, 200);
  view = FallbackViewSchema.parse(res.json());
  assert.deepEqual(view, {
    project: own,
    global: globalChain,
    effective: own,
    from: "project",
  });
  assert.deepEqual(FallbackViewSchema.parse((await get(app, url)).json()), view);

  // Частичное переопределение: links наследуются, retries свои
  const onlyRetries = { links: null, retries: 1 };
  res = await put(app, url, onlyRetries);
  assert.equal(res.statusCode, 200);
  view = FallbackViewSchema.parse(res.json());
  assert.deepEqual(view, {
    project: onlyRetries,
    global: globalChain,
    effective: { links: globalChain.links, retries: 1 },
    from: "project",
  });

  // Снова null → возврат к наследованию общей цепочки
  res = await put(app, url, { links: null, retries: null });
  assert.equal(res.statusCode, 200);
  view = FallbackViewSchema.parse(res.json());
  assert.deepEqual(view, {
    project: EMPTY_PROJECT_FALLBACK,
    global: globalChain,
    effective: globalChain,
    from: "global",
  });
  assert.deepEqual(FallbackViewSchema.parse((await get(app, url)).json()), view);
});

test("неверные звенья общей цепочки — 400 с номером звена, сохранённое не меняется", async (t) => {
  const { app } = mk(t);
  const initial = { links: [{ engine: "claude", model: "claude-sonnet-5-5" }], retries: 2 };
  assert.equal((await put(app, "/api/fallback", initial)).statusCode, 200);

  // 1. Неизвестный движок во втором звене
  let res = await put(app, "/api/fallback", {
    links: [{ engine: "claude" }, { engine: "nope" }],
    retries: 3,
  });
  assertApiError(res, 400, "bad_request", /звено 2: движка nope нет в сервисе/);
  assert.deepEqual(FallbackChainSchema.parse((await get(app, "/api/fallback")).json()), initial);

  // 2. Модель не из каталога
  res = await put(app, "/api/fallback", {
    links: [{ engine: "codex" }, { engine: "claude", model: "zzz" }],
    retries: 1,
  });
  assertApiError(res, 400, "bad_request", /звено 2: модели zzz для движка claude нет в каталоге/);
  assert.deepEqual(FallbackChainSchema.parse((await get(app, "/api/fallback")).json()), initial);

  // 3. Модель чужого провайдера (claude-opus-5-5 на codex)
  res = await put(app, "/api/fallback", {
    links: [{ engine: "claude" }, { engine: "codex", model: "claude-opus-5-5" }],
    retries: 1,
  });
  assertApiError(res, 400, "bad_request", /звено 2: модели claude-opus-5-5 для движка codex нет в каталоге/);
  assert.deepEqual(FallbackChainSchema.parse((await get(app, "/api/fallback")).json()), initial);

  // 4. Модель по ключу API на движке по подписке отклоняется
  res = await put(app, "/api/fallback", {
    links: [{ engine: "claude", model: "claude-keyed" }],
    retries: 1,
  });
  assertApiError(res, 400, "bad_request", /звено 1: модель claude-keyed — по ключу API: только на движке claude-api/);
  assert.deepEqual(FallbackChainSchema.parse((await get(app, "/api/fallback")).json()), initial);

  // 5. Нарушение схемы (дубликат звена, retries вне 1..3)
  res = await put(app, "/api/fallback", {
    links: [{ engine: "claude" }, { engine: "claude" }],
    retries: 1,
  });
  assertApiError(res, 400, "bad_request", /^Неверные поля — links: /);
  res = await put(app, "/api/fallback", { links: [], retries: 4 });
  assertApiError(res, 400, "bad_request", /^Неверные поля — retries: /);
  assert.deepEqual(FallbackChainSchema.parse((await get(app, "/api/fallback")).json()), initial);
});

test("неверное звено проекта — 400 с номером звена, цепочка проекта не меняется", async (t) => {
  const { app, project } = mk(t);
  const url = `/api/projects/${project.id}/fallback`;
  const initial = { links: [{ engine: "codex" }], retries: 2 };
  assert.equal((await put(app, url, initial)).statusCode, 200);

  const res = await put(app, url, {
    links: [{ engine: "claude" }, { engine: "codex", model: "claude-opus-5-5" }],
    retries: 3,
  });
  assertApiError(res, 400, "bad_request", /звено 2: модели claude-opus-5-5 для движка codex нет в каталоге/);

  const after = FallbackViewSchema.parse((await get(app, url)).json());
  assert.deepEqual(after.project, initial);
  assert.equal(after.from, "project");
});

test("несуществующий проект и неверный pid — 404", async (t) => {
  const { app } = mk(t);
  const body = { links: null, retries: null };

  assertApiError(await get(app, "/api/projects/999/fallback"), 404, "not_found", /Проект 999 не найден/);
  assertApiError(await put(app, "/api/projects/999/fallback", body), 404, "not_found", /Проект 999 не найден/);
  assertApiError(await get(app, "/api/projects/abc/fallback"), 404, "not_found", /Проект abc не найден/);
  assertApiError(await put(app, "/api/projects/abc/fallback", body), 404, "not_found", /Проект abc не найден/);
});

test("без токена — 401; с телефона чтение открыто, запись — 403", async (t) => {
  const { app, db, project } = mk(t);
  const projUrl = `/api/projects/${project.id}/fallback`;

  for (const [method, url] of [
    ["GET", "/api/fallback"],
    ["PUT", "/api/fallback"],
    ["GET", projUrl],
    ["PUT", projUrl],
  ] as const) {
    const res = await app.inject({ method, url, ...(method === "PUT" ? { payload: { links: [], retries: 1 } } : {}) });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
  }

  const secret = "phone-secret-token";
  insertPairSession(db, secret, nowSecond(new Date()), "PhoneTest");
  const phoneHeaders = {
    host: "mac.tail123.ts.net",
    cookie: `${SESSION_COOKIE}=${secret}`,
  };

  assert.equal((await app.inject({ method: "GET", url: "/api/fallback", headers: phoneHeaders })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: projUrl, headers: phoneHeaders })).statusCode, 200);
  assertApiError(
    await app.inject({ method: "PUT", url: "/api/fallback", headers: phoneHeaders, payload: { links: [], retries: 2 } }),
    403,
    "forbidden",
    /с телефона недоступно/,
  );
  assertApiError(
    await app.inject({ method: "PUT", url: projUrl, headers: phoneHeaders, payload: { links: null, retries: 2 } }),
    403,
    "forbidden",
    /с телефона недоступно/,
  );
});
