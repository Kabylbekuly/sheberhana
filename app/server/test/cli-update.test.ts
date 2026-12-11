import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, EngineCliUpdateResultSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerEngineCliUpdate } from "../src/api/engine-cli-update.ts";
import { cliUpdateRunning, outputTail, updateCli } from "../src/engines/cli-update.ts";
import type { CliRun } from "../src/engines/cli-update.ts";
import { cachedCliVersion, resetCliVersions } from "../src/engines/cli-versions.ts";
import { holdEngine } from "../src/runner/capacity.ts";
import type { EngineAdapter } from "../src/engines/types.ts";

function mkApp(opts: { run: CliRun; version?: () => string; runners?: { agent_id?: number }[]; command?: string | null }) {
  const db = openDb(":memory:");
  const a = insertAgent(db, { name: "w1", role: "worker", engine: "eng", allowed_commands: [] });
  const adapter: EngineAdapter = {
    name: "eng",
    run: () => (async function* () {})(),
    probe: async () => ({ installed: true, version: opts.version ? opts.version() : "1.0.0" }),
  };
  const other: EngineAdapter = { name: "other", run: () => (async function* () {})() };
  const pool = { listAll: () => (opts.runners ?? []).map((r) => ({ ...r })) } as never;
  const app = Fastify();
  registerErrorHandler(app);
  registerEngineCliUpdate(app, { db, engines: { eng: adapter, other }, pool }, {
    run: opts.run,
    command: (n) => (n === "eng" ? (opts.command === undefined ? "do-update" : opts.command) : null),
  });
  return { app, agentId: a.id };
}

const post = (app: ReturnType<typeof mkApp>["app"], name = "eng") =>
  app.inject({ method: "POST", url: `/api/engines/${name}/update-cli` });

test("нет движка → 404, команда не запущена", async () => {
  let calls = 0;
  const { app } = mkApp({ run: async () => (calls++, { ok: true, output: "" }) });
  const res = await post(app, "nope");
  assert.equal(res.statusCode, 404);
  ApiErrorSchema.parse(res.json());
  assert.equal(calls, 0);
});

test("команды обновления нет → 400, не запущено", async () => {
  let calls = 0;
  const { app } = mkApp({ run: async () => (calls++, { ok: true, output: "" }), command: null });
  assert.equal((await post(app)).statusCode, 400);
  assert.equal(calls, 0);
});

test("занята сессия движка → 409, команда не запущена; чужой движок не мешает", async (t) => {
  let calls = 0;
  const { app } = mkApp({ run: async () => (calls++, { ok: true, output: "ok" }) });
  const free = holdEngine("other");
  t.after(free);
  const rel = holdEngine("eng");
  const res = await post(app);
  assert.equal(res.statusCode, 409);
  assert.match(ApiErrorSchema.parse(res.json()).message, /запущенные агенты/);
  assert.equal(calls, 0);
  rel();
  assert.equal((await post(app)).statusCode, 200);
  assert.equal(calls, 1);
});

test("живой исполнитель с агентом движка → 409; исполнитель без агента не считается", async () => {
  let calls = 0;
  const run: CliRun = async () => (calls++, { ok: true, output: "" });
  const first = mkApp({ run, runners: [{}] });
  assert.equal((await post(first.app)).statusCode, 200);
  const busy = mkApp({ run, runners: [{ agent_id: 1 }] });
  assert.equal(busy.agentId, 1);
  assert.equal((await post(busy.app)).statusCode, 409);
  assert.equal(calls, 1);
});

test("свободен: команда из файла запущена, кэш сброшен и перечитан, версия в ответе", async (t) => {
  t.after(() => resetCliVersions("eng"));
  let version = "1.0.0";
  const cmds: string[] = [];
  const { app } = mkApp({
    version: () => version,
    run: async (c) => (cmds.push(c), (version = "2.0.0"), { ok: true, output: "a\nновая 2.0.0\n" }),
  });
  const res = await post(app);
  assert.equal(res.statusCode, 200);
  const body = EngineCliUpdateResultSchema.parse(res.json());
  assert.deepEqual(cmds, ["do-update"]);
  assert.equal(body.ok, true);
  assert.equal(body.version, "2.0.0");
  assert.equal(cachedCliVersion("eng")?.version, "2.0.0");
  assert.match(body.message, /новая 2\.0\.0/);
});

test("ошибка команды → ok:false с хвостом, кэш сброшен, версии нет", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `строка ${i}`).join("\n");
  const { app } = mkApp({ run: async () => ({ ok: false, output: lines }) });
  const body = EngineCliUpdateResultSchema.parse((await post(app)).json());
  assert.equal(body.ok, false);
  assert.equal(body.version, undefined);
  assert.match(body.message, /строка 29/);
  assert.doesNotMatch(body.message, /строка 5\b/);
  assert.equal(cachedCliVersion("eng"), undefined);
});

test("двойной вызов, пока идёт первый → второй 409 «уже идёт»", async (t) => {
  t.after(() => resetCliVersions("eng"));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const { app } = mkApp({ run: async () => (calls++, await gate, { ok: true, output: "" }) });
  const first = post(app);
  await new Promise((r) => setImmediate(r));
  assert.equal(cliUpdateRunning("eng"), true);
  const second = await post(app);
  assert.equal(second.statusCode, 409);
  assert.match(ApiErrorSchema.parse(second.json()).message, /уже идёт/);
  release();
  assert.equal((await first).statusCode, 200);
  assert.equal(calls, 1);
  assert.equal(cliUpdateRunning("eng"), false);
});

test("updateCli: busy → не запущено; бросок run → ok:false и флаг снят", async () => {
  let calls = 0;
  const r1 = await updateCli("e1", { command: "x", busy: true, run: async () => (calls++, { ok: true, output: "" }) });
  assert.equal(r1.ok, false);
  assert.equal(calls, 0);
  const r2 = await updateCli("e1", { command: "x", busy: false, run: async () => { throw new Error("бум"); } });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /бум/);
  assert.equal(cliUpdateRunning("e1"), false);
  const r3 = await updateCli("e1", { command: null, busy: false });
  assert.equal(r3.ok, false);
});

test("outputTail: последние строки без пустых", () => {
  assert.equal(outputTail("a\n\nb\nc\n", 2), "b\nc");
});

test("маршрут грузится синхронным require (автозагрузка api/): без top-level await в цепочке импортов", () => {
  const require = createRequire(import.meta.url);
  const mod = require("../src/api/engine-cli-update.ts") as Record<string, unknown>;
  assert.equal(typeof mod.register, "function");
});
