import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, ModelSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerModels } from "../src/api/models.ts";

function mkApp() {
  const app = Fastify();
  registerErrorHandler(app);
  registerModels(app, { db: openDb(":memory:") });
  return app;
}

function assertApiError(body: string, error: string): void {
  const e = ApiErrorSchema.parse(JSON.parse(body));
  assert.equal(e.error, error);
}

test("список свежей базы — четыре модели Claude, GPT-6 Astra, пять моделей Antigravity и три Qwen по id", async () => {
  const app = mkApp();
  const res = await app.inject({ method: "GET", url: "/api/models" });
  assert.equal(res.statusCode, 200);
  const list = res.json().map((m: unknown) => ModelSchema.parse(m));
  assert.deepEqual(
    list.map((m: { model_id: string }) => m.model_id).sort(),
    [
      "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5",
      "gemini-3.8-flash-medium", "gemini-4-argon-high", "gemini-4-carbon-high", "gemini-4-hydrogen-high",
      "gemini-4-neon-high", "gpt-6-astra", "qwen3.8-flash", "qwen3.8-max", "qwen4-max",
    ],
  );
  const provider = (id: string) =>
    id === "gpt-6-astra" ? "openai" : id.startsWith("gemini-") ? "google" : id.startsWith("qwen") ? "qwen" : "anthropic";
  assert.ok(list.every((m: { provider: string; model_id: string }) => m.provider === provider(m.model_id)));
  const agy = list.filter((m: { engine?: string }) => m.engine === "antigravity");
  assert.deepEqual(
    agy.map((m: { name?: string; tier?: string | null }) => [m.name, m.tier ?? null]),
    [
      ["Gemini 4 Neon", null],
      ["Gemini 4 Carbon", null],
      ["Gemini 4 Argon", null],
      ["Gemini 4 Hydrogen", null],
      ["Gemini 3.8 Flash", "cheap"],
    ],
  );
  // движок qwen (миграция 20261211-spr-67-engines-qwen): подписка Qwen, цен нет
  const qwen = list.filter((m: { engine?: string }) => m.engine === "qwen");
  assert.deepEqual(
    qwen.map((m: { name?: string; tier?: string | null; price_input: number; price_output: number }) => [m.name, m.tier ?? null, m.price_input, m.price_output]),
    [
      ["Qwen4 Max", "strong", 0, 0],
      ["Qwen3.8 Max", "mid", 0, 0],
      ["Qwen3.8 Flash", "cheap", 0, 0],
    ],
  );
  const ids = list.map((m: { id: number }) => m.id);
  assert.deepEqual(ids, [...ids].sort((a: number, b: number) => a - b));
});

test("свежая база: цены каталога ненулевые, у Fable и Neon — нули", async () => {
  const app = mkApp();
  const list = (await app.inject({ method: "GET", url: "/api/models" })).json().map((m: unknown) => ModelSchema.parse(m));
  const prices = (id: string) => {
    const m = list.find((x: { model_id: string }) => x.model_id === id)!;
    return [m.price_input, m.price_output, m.price_cache_read, m.price_cache_write];
  };
  assert.deepEqual(prices("claude-opus-5-5"), [4, 20, 0.2, 5]);
  assert.deepEqual(prices("claude-sonnet-5-5"), [2, 10, 0.2, 2.5]);
  assert.deepEqual(prices("claude-haiku-5-5"), [0.1, 0.5, 0.01, 0.125]);
  assert.deepEqual(prices("gpt-6-astra"), [10, 50, 1, 12.5]);
  assert.deepEqual(prices("gemini-4-argon-high"), [2, 10, 0.1, 0]);
  assert.deepEqual(prices("gemini-4-hydrogen-high"), [2.7, 13.5, 0.135, 0]);
  assert.deepEqual(prices("gemini-4-carbon-high"), [1.5, 7.5, 0.075, 0]);
  assert.deepEqual(prices("gemini-3.8-flash-medium"), [0.75, 3.75, 0, 0]);
  assert.deepEqual(prices("claude-fable-5-2"), [0, 0, 0, 0]);
  assert.deepEqual(prices("gemini-4-neon-high"), [0, 0, 0, 0]);
});

test("добавление модели и чтение в списке; цены по умолчанию 0", async () => {
  const app = mkApp();
  const res = await app.inject({
    method: "POST",
    url: "/api/models",
    payload: { provider: "openai", model_id: "gpt-x", connection: "cli", price_input: 1.5 },
  });
  assert.equal(res.statusCode, 201);
  const m = ModelSchema.parse(res.json());
  assert.equal(m.price_input, 1.5);
  assert.equal(m.price_output, 0);
  const list = (await app.inject({ method: "GET", url: "/api/models" })).json();
  assert.deepEqual(list.at(-1), m);
  assert.ok(list.length > 1);
  assert.equal(new Set(list.map((x: { id: number }) => x.id)).size, list.length);
});

test("дубликат provider+model_id — 409", async () => {
  const app = mkApp();
  const res = await app.inject({
    method: "POST",
    url: "/api/models",
    payload: { provider: "anthropic", model_id: "claude-opus-5-5", connection: "cli" },
  });
  assert.equal(res.statusCode, 409);
  assertApiError(res.body, "conflict");
});

test("отрицательная цена и неверное тело при создании — 400", async () => {
  const app = mkApp();
  const neg = await app.inject({
    method: "POST",
    url: "/api/models",
    payload: { provider: "p", model_id: "m", connection: "cli", price_output: -1 },
  });
  assert.equal(neg.statusCode, 400);
  assertApiError(neg.body, "bad_request");
  const bad = await app.inject({ method: "POST", url: "/api/models", payload: { provider: "p" } });
  assert.equal(bad.statusCode, 400);
});

test("правка цен и connection: api_key", async () => {
  const app = mkApp();
  const first = (await app.inject({ method: "GET", url: "/api/models" })).json()[0];
  const res = await app.inject({
    method: "PATCH",
    url: "/api/models/" + first.id,
    payload: { connection: "api_key", price_input: 3, price_cache_write: 0.5 },
  });
  assert.equal(res.statusCode, 200);
  const m = ModelSchema.parse(res.json());
  assert.equal(m.connection, "api_key");
  assert.equal(m.price_input, 3);
  assert.equal(m.price_cache_write, 0.5);
  assert.equal(m.model_id, first.model_id);
  assert.equal(m.price_output, first.price_output);
});

test("PATCH: model_id, provider, лишнее поле, пустое тело, отрицательная цена — 400", async () => {
  const app = mkApp();
  const url = "/api/models/1";
  for (const payload of [
    { model_id: "other" },
    { provider: "other" },
    { api_key: "secret" },
    {},
    { price_input: -1 },
  ]) {
    const res = await app.inject({ method: "PATCH", url, payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assertApiError(res.body, "bad_request");
  }
});

test("GET отдаёт engine, name и tier для моделей каталога", async () => {
  const app = mkApp();
  const list = (await app.inject({ method: "GET", url: "/api/models" })).json().map((m: unknown) => ModelSchema.parse(m));
  const by = Object.fromEntries(list.map((m: { model_id: string }) => [m.model_id, m]));
  assert.ok(list.every((m: { engine?: string; name?: string }) => m.engine && m.name));
  assert.equal(by["claude-opus-5-5"].name, "Opus");
  assert.equal(by["claude-opus-5-5"].engine, "claude");
  assert.equal(by["claude-opus-5-5"].tier, "strong");
  assert.equal(by["claude-haiku-5-5"].tier, "cheap");
  assert.equal(by["claude-sonnet-5-5"].tier, "mid");
});

test("создание: engine из провайдера, name = model_id, tier пустой; явные значения сохраняются", async () => {
  const app = mkApp();
  const a = ModelSchema.parse(
    (await app.inject({ method: "POST", url: "/api/models", payload: { provider: "openai", model_id: "gpt-x", connection: "cli" } })).json(),
  );
  assert.equal(a.engine, "codex");
  assert.equal(a.name, "gpt-x");
  assert.equal(a.tier ?? null, null);
  const b = ModelSchema.parse(
    (await app.inject({
      method: "POST",
      url: "/api/models",
      payload: { provider: "google", model_id: "g-y", connection: "cli", engine: "gemini", name: "Gy", tier: "mid" },
    })).json(),
  );
  assert.deepEqual([b.engine, b.name, b.tier], ["gemini", "Gy", "mid"]);
  const bad = await app.inject({
    method: "POST",
    url: "/api/models",
    payload: { provider: "p", model_id: "m", connection: "cli", tier: "huge" },
  });
  assert.equal(bad.statusCode, 400);
});

test("PATCH меняет name и tier, tier можно сбросить; engine менять нельзя", async () => {
  const app = mkApp();
  const url = "/api/models/1";
  const res = await app.inject({ method: "PATCH", url, payload: { name: "Новое", tier: "cheap" } });
  assert.equal(res.statusCode, 200);
  const m = ModelSchema.parse(res.json());
  assert.deepEqual([m.name, m.tier], ["Новое", "cheap"]);
  const cleared = ModelSchema.parse((await app.inject({ method: "PATCH", url, payload: { tier: null } })).json());
  assert.equal(cleared.tier ?? null, null);
  assert.equal(cleared.name, "Новое");
  assert.equal((await app.inject({ method: "PATCH", url, payload: { engine: "codex" } })).statusCode, 400);
  assert.equal((await app.inject({ method: "PATCH", url, payload: { tier: "huge" } })).statusCode, 400);
});

test("PATCH: нет такой модели или id не число — 404", async () => {
  const app = mkApp();
  for (const id of ["9999", "abc", "1.5", "-1"]) {
    const res = await app.inject({ method: "PATCH", url: "/api/models/" + id, payload: { price_input: 1 } });
    assert.equal(res.statusCode, 404, id);
    assertApiError(res.body, "not_found");
  }
});
