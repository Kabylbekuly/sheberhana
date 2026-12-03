import { test } from "node:test";
import assert from "node:assert/strict";
import { API_KEY_ENGINES, connectionAllowed, engineProvider } from "../src/index.ts";

test("провайдер движка claude-api — anthropic, как у claude", () => {
  assert.equal(engineProvider("claude-api"), "anthropic");
  assert.equal(engineProvider("claude"), "anthropic");
});

test("неизвестный движок остаётся своим провайдером", () => {
  assert.equal(engineProvider("claude-api-x"), "claude-api-x");
});

test("API_KEY_ENGINES и connectionAllowed: api_key только на claude-api, cli на любом движке, кроме claude-api", () => {
  assert.deepEqual(API_KEY_ENGINES, ["claude-api"]);

  for (const engine of ["claude", "codex", "antigravity", "claude-api-x", "custom", ""]) {
    assert.equal(connectionAllowed("cli", engine, "m-1"), null);
    assert.equal(connectionAllowed("cli", engine), null);
  }

  assert.equal(
    connectionAllowed("cli", "claude-api", "claude-sub"),
    "модель claude-sub — по подписке: на движке claude-api (по ключу API) не запускается",
  );
  assert.equal(
    connectionAllowed("cli", "claude-api"),
    "модель — по подписке: на движке claude-api (по ключу API) не запускается",
  );

  assert.equal(connectionAllowed("api_key", "claude-api", "claude-keyed"), null);
  assert.equal(connectionAllowed("api_key", "claude-api"), null);

  for (const engine of ["claude", "codex", "antigravity", "claude-api-x", ""]) {
    assert.equal(
      connectionAllowed("api_key", engine, "claude-keyed"),
      "модель claude-keyed — по ключу API: только на движке claude-api",
    );
    assert.equal(
      connectionAllowed("api_key", engine),
      "модель — по ключу API: только на движке claude-api",
    );
  }
});
