import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sheberhanaHome } from "../src/home.ts";
import { bearerMcpKey, checkAuthHeader, loadOrCreateToken, mcpKeyHash, newMcpKey } from "../src/token.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-token-"));
}

test("токен создаётся с правами 0600", () => {
  const dir = tmp();
  const token = loadOrCreateToken(dir);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(path.join(dir, "token")).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(dir, "token"), "utf8"), token);
});

test("повторный вызов возвращает тот же токен", () => {
  const dir = tmp();
  assert.equal(loadOrCreateToken(dir), loadOrCreateToken(dir));
});

test("права 0644 исправляются на 0600", () => {
  const dir = tmp();
  const token = loadOrCreateToken(dir);
  fs.chmodSync(path.join(dir, "token"), 0o644);
  assert.equal(loadOrCreateToken(dir), token);
  assert.equal(fs.statSync(path.join(dir, "token")).mode & 0o777, 0o600);
});

test("пустой файл токена — ошибка", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "token"), "", { mode: 0o600 });
  assert.throws(() => loadOrCreateToken(dir));
});

test("checkAuthHeader", () => {
  assert.equal(checkAuthHeader("Bearer abc", "abc"), true);
  assert.equal(checkAuthHeader("Bearer abd", "abc"), false);
  assert.equal(checkAuthHeader("Bearer abcd", "abc"), false);
  assert.equal(checkAuthHeader("abc", "abc"), false);
  assert.equal(checkAuthHeader("Bearer ", "abc"), false);
  assert.equal(checkAuthHeader("", "abc"), false);
  assert.equal(checkAuthHeader(undefined, "abc"), false);
});

test("ключ MCP: префикс, случайный, хеш sha256, разбор заголовка", () => {
  const a = newMcpKey();
  assert.match(a, /^qjk_[0-9a-f]{64}$/);
  assert.notEqual(newMcpKey(), a);
  assert.match(mcpKeyHash(a), /^[0-9a-f]{64}$/);
  assert.notEqual(mcpKeyHash(a), a);
  assert.equal(mcpKeyHash(a), mcpKeyHash(a));
  assert.equal(bearerMcpKey(`Bearer ${a}`), a);
  assert.equal(bearerMcpKey("Bearer qjk_"), null);
  assert.equal(bearerMcpKey("Bearer abc"), null);
  assert.equal(bearerMcpKey(a), null);
  assert.equal(bearerMcpKey(undefined), null);
});

test("sheberhanaHome", () => {
  assert.equal(sheberhanaHome({ SHEBERHANA_HOME: "/x" }), "/x");
  assert.equal(sheberhanaHome({}), path.join(os.homedir(), ".sheberhana"));
});
