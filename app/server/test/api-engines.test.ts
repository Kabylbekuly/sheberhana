import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, EngineInfoSchema, EnginePingResultSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertModel } from "../src/db/agents.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerEngines } from "../src/api/engines.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter } from "../src/engines/types.ts";

function mkApp(extra: Record<string, EngineAdapter> = {}) {
  const db = openDb(":memory:");
  const price = { price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 };
  insertModel(db, { provider: "fake", model_id: "fake-1", connection: "cli", ...price });
  insertModel(db, { provider: "fake", model_id: "fake-key", connection: "api_key", ...price });
  const app = Fastify();
  registerErrorHandler(app);
  registerEngines(app, { db, engines: { fake: createFakeAdapter(), ...extra }, pingTimeoutMs: 2000 });
  return app;
}

test("список движков по алфавиту; без probe — установлен", async () => {
  const noProbe: EngineAdapter = { name: "aaa", run: () => (async function* () {})() };
  const missing: EngineAdapter = {
    name: "zzz",
    run: () => (async function* () {})(),
    probe: async () => ({ installed: false, message: "нет команды" }),
  };
  const app = mkApp({ aaa: noProbe, zzz: missing });
  const res = await app.inject({ method: "GET", url: "/api/engines" });
  assert.equal(res.statusCode, 200);
  const list = (res.json() as unknown[]).map((x) => EngineInfoSchema.parse(x));
  assert.deepEqual(list, [
    { name: "aaa", installed: true, message: "установка не проверяется" },
    { name: "fake", installed: true, version: "fake" },
    { name: "zzz", installed: false, message: "нет команды" },
  ]);
});

test("ping: нет движка → 404", async () => {
  const res = await mkApp().inject({ method: "POST", url: "/api/engines/nope/ping" });
  assert.equal(res.statusCode, 404);
  ApiErrorSchema.parse(res.json());
});

test("ping: модели нет в каталоге → 400", async () => {
  const res = await mkApp().inject({ method: "POST", url: "/api/engines/fake/ping", payload: { model: "нет" } });
  assert.equal(res.statusCode, 400);
  ApiErrorSchema.parse(res.json());
});

test("ping: модель api_key — без запуска", async () => {
  let ran = false;
  const spy: EngineAdapter = { name: "fake", run: () => ((ran = true), createFakeAdapter().run as never) };
  const app = mkApp({ fake: spy });
  const res = await app.inject({ method: "POST", url: "/api/engines/fake/ping", payload: { model: "fake-key" } });
  assert.equal(res.statusCode, 200);
  const r = EnginePingResultSchema.parse(res.json());
  assert.equal(r.ok, false);
  assert.equal(r.message, "модель fake-key — по ключу API: только на движке claude-api");
  assert.equal(ran, false);
});

test("ping: CLI не установлен — без запуска", async () => {
  let ran = false;
  const missing: EngineAdapter = {
    name: "zzz",
    run: () => ((ran = true), (async function* () {})()),
    probe: async () => ({ installed: false, message: "команда zzz не установлена" }),
  };
  const res = await mkApp({ zzz: missing }).inject({ method: "POST", url: "/api/engines/zzz/ping" });
  const r = EnginePingResultSchema.parse(res.json());
  assert.equal(r.ok, false);
  assert.equal(r.message, "команда zzz не установлена");
  assert.equal(ran, false);
});

test("ping на fake: успех с расходом, тело можно не передавать", async () => {
  const app = mkApp();
  const a = await app.inject({ method: "POST", url: "/api/engines/fake/ping", payload: { model: "fake-1" } });
  assert.equal(a.statusCode, 200);
  const r = EnginePingResultSchema.parse(a.json());
  assert.equal(r.ok, true);
  assert.equal(r.message, "отвечает");
  assert.equal(r.model, "fake-1");
  assert.equal(r.usage?.status, "ok");
  const b = await app.inject({ method: "POST", url: "/api/engines/fake/ping" });
  assert.equal(EnginePingResultSchema.parse(b.json()).ok, true);
});
