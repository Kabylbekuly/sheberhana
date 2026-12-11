import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Fastify from "fastify";
import { CLI_PATH, registerCliHint } from "./cli-hint.ts";
import { openDb } from "../db/index.ts";

// GET /api/cli-hint: команда с полным путём — только запросу с этой машины.

async function get(headers: Record<string, string> = {}) {
  const app = Fastify();
  registerCliHint(app, { db: openDb(":memory:") });
  const res = await app.inject({ method: "GET", url: "/api/cli-hint", headers });
  await app.close();
  return res;
}

test("локальный запрос: абсолютный путь к bin/sheberhana", async () => {
  const res = await get({ host: "127.0.0.1:4310" });
  assert.equal(res.statusCode, 200);
  const { command } = res.json() as { command: string | null };
  assert.equal(command, `${CLI_PATH} open`);
  assert.ok(path.isAbsolute(CLI_PATH));
  assert.ok(CLI_PATH.endsWith(path.join("app", "bin", "sheberhana")));
});

test("через tailnet: null, путь машины не раскрывается", async () => {
  const res = await get({ host: "mac.tail1234.ts.net" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { command: null });
  assert.ok(!res.body.includes(CLI_PATH));
});
