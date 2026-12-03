import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AGENT_PRESETS, AgentSchema, ApiErrorSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent, listAgents } from "../src/db/agents.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerAgents } from "../src/api/agents.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

function mkApp() {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  registerAgents(app, { db, engines: { claude: createFakeAdapter() } });
  return { app, db };
}

test("GET presets на свежей базе: девять, installed false, модель по уровню", async () => {
  const { app, db } = mkApp();
  const res = await app.inject({ method: "GET", url: "/api/agents/presets" });
  assert.equal(res.statusCode, 200);
  const list = res.json() as Array<Record<string, unknown>>;
  assert.equal(list.length, AGENT_PRESETS.length);
  assert.ok(list.every((p) => p.installed === false));
  const by = Object.fromEntries(list.map((p) => [p.key, p]));
  assert.equal(by["junior-dev"].model, "claude-haiku-5-5");
  assert.equal(by["dev"].model, "claude-sonnet-5-5");
  assert.equal(by["senior-dev"].model, "claude-opus-5-5");
  assert.equal(listAgents(db).length, 0, "сами агенты не создаются");
});

test("POST presets/:key создаёт агента, после этого installed true", async () => {
  const { app } = mkApp();
  const res = await app.inject({ method: "POST", url: "/api/agents/presets/senior-dev" });
  assert.equal(res.statusCode, 201);
  const a = AgentSchema.parse(res.json());
  assert.equal(a.name, "senior-dev");
  assert.equal(a.level, "senior");
  assert.equal(a.role, "worker");
  assert.equal(a.model, "claude-opus-5-5");
  assert.equal(a.budget_usd, 8);
  const list = (await app.inject({ method: "GET", url: "/api/agents/presets" })).json() as Array<{
    key: string;
    installed: boolean;
  }>;
  assert.deepEqual(list.filter((p) => p.installed).map((p) => p.key), ["senior-dev"]);
});

test("POST presets/:key: имя занято — 409, неизвестный ключ — 404", async () => {
  const { app, db } = mkApp();
  insertAgent(db, { name: "dev", role: "worker", engine: "claude", allowed_commands: [] });
  const busy = await app.inject({ method: "POST", url: "/api/agents/presets/dev" });
  assert.equal(busy.statusCode, 409);
  const e = ApiErrorSchema.parse(busy.json());
  assert.equal(e.error, "conflict");
  assert.match(e.message, /dev/);
  const unknown = await app.inject({ method: "POST", url: "/api/agents/presets/nope" });
  assert.equal(unknown.statusCode, 404);
});

test("POST presets/install создаёт всех, повтор — всех пропускает", async () => {
  const { app, db } = mkApp();
  insertAgent(db, { name: "lead", role: "lead", engine: "claude", allowed_commands: [] });
  const first = await app.inject({ method: "POST", url: "/api/agents/presets/install" });
  assert.equal(first.statusCode, 200);
  const r1 = first.json() as { created: Array<{ name: string }>; skipped: string[] };
  assert.equal(r1.created.length, AGENT_PRESETS.length - 1);
  assert.deepEqual(r1.skipped, ["lead"]);
  assert.equal(listAgents(db).length, AGENT_PRESETS.length);
  const second = await app.inject({ method: "POST", url: "/api/agents/presets/install" });
  const r2 = second.json() as { created: unknown[]; skipped: string[] };
  assert.deepEqual(r2.created, []);
  assert.deepEqual(r2.skipped, AGENT_PRESETS.map((p) => p.name));
  assert.equal(listAgents(db).length, AGENT_PRESETS.length);
});

test("нет модели в каталоге — агент создаётся без модели", async () => {
  const { app, db } = mkApp();
  db.exec("DELETE FROM models");
  const list = (await app.inject({ method: "GET", url: "/api/agents/presets" })).json() as Array<{ model: unknown }>;
  assert.ok(list.every((p) => p.model === null));
  const res = await app.inject({ method: "POST", url: "/api/agents/presets/dev" });
  assert.equal(res.statusCode, 201);
  assert.equal(AgentSchema.parse(res.json()).model, undefined);
});
