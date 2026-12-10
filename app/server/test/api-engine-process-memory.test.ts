import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ProcessMemorySnapshotSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerProcessMemory } from "../src/api/engine-process-memory.ts";
import { resetCollector } from "../src/memory/collector.ts";
import { publishSnapshot, resetMemoryRuntime } from "../src/memory/runtime.ts";
import { openDb } from "../src/db/index.ts";
import { phoneAllowed } from "../src/token.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const fresh = (sampled_at: string | null) => ({
  state: "fresh" as const,
  sampled_at,
  metric: "footprint" as const,
  partial: false,
  totals: { runners: 5, checks: null, external: null },
  consumers: [],
});

beforeEach(() => {
  resetMemoryRuntime();
  resetCollector();
});

test("GET отдаёт кеш и считает возраст: свежий → fresh, старый → stale", async (t) => {
  const app = Fastify();
  let now = Date.parse("2026-12-10T13:00:10Z");
  registerProcessMemory(app, { collect: false, now: () => now });
  t.after(() => app.close());
  publishSnapshot(fresh("2026-12-10 13:00:00"));
  const a = await app.inject({ method: "GET", url: "/api/engines/process-memory" });
  assert.equal(ProcessMemorySnapshotSchema.parse(a.json()).state, "fresh");
  now = Date.parse("2026-12-10T13:01:00Z");
  const b = await app.inject({ method: "GET", url: "/api/engines/process-memory" });
  assert.equal(b.json().state, "stale");
  assert.equal(b.json().totals.runners, 5);
});

test("до первого сбора — unavailable", async (t) => {
  const app = Fastify();
  registerProcessMemory(app, { collect: false });
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/api/engines/process-memory" })).json().state, "unavailable");
});

test("onClose останавливает сборщик; первый сбор запускается в фоне", async () => {
  const app = Fastify();
  let calls = 0;
  let cleared = 0;
  registerProcessMemory(app, {
    collector: {
      platform: "linux",
      publish: () => {},
      setInterval: (() => ({})) as never,
      clearInterval: (() => { cleared++; }) as never,
      exec: async () => { calls++; return ""; },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 0, "не-macOS не запускает команд");
  await app.close();
  assert.equal(cleared, 1);
});

test("через buildApp: нужен токен; телефону путь закрыт", async (t) => {
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "t" });
  t.after(() => app.close());
  assert.equal((await app.inject({ method: "GET", url: "/api/engines/process-memory" })).statusCode, 401);
  const ok = await app.inject({ method: "GET", url: "/api/engines/process-memory", headers: AUTH });
  assert.equal(ok.statusCode, 200);
  assert.equal(ProcessMemorySnapshotSchema.safeParse(ok.json()).success, true);
  assert.equal(phoneAllowed("GET", "/api/engines/process-memory"), false);
});
