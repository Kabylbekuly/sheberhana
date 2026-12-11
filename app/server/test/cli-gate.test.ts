import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { refreshCliVersions, resetCliVersions, useCliRequirements } from "../src/engines/cli-versions.ts";
import { cliGate } from "../src/runner/cli-gate.ts";
import { launch } from "../src/runner/worker-execute.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

const REQ = { qwen: { update_command: "npm i -g qwen", rules: [{ model_id: "qwen3.8-max", min_version: "0.5.0" }] } };

async function setup(t: { after: (f: () => void) => void }, version: string | undefined): Promise<DatabaseSync> {
  const db = openDb(":memory:");
  useCliRequirements(REQ);
  resetCliVersions();
  t.after(() => {
    useCliRequirements(null);
    resetCliVersions();
  });
  insertAgent(db, { name: "q1", role: "worker", engine: "qwen", model: "qwen3.8-max", allowed_commands: [] });
  const probe = async () => ({ installed: true, ...(version !== undefined ? { version } : {}) });
  await refreshCliVersions({ qwen: { name: "qwen", probe } as unknown as EngineAdapter });
  return db;
}

function fakeCtx(db: DatabaseSync) {
  const rec = { notes: [] as string[], released: [] as string[], states: [] as unknown[], logs: [] as string[] };
  const ctx = {
    db,
    pid: 1,
    name: "auto-1",
    signal: new AbortController().signal,
    opts: { log: (m: string) => rec.logs.push(m) },
    board: {
      note: (_p: number, _i: string, _w: string, m: string) => void rec.notes.push(m),
      release: (_p: number, _i: string, m: string) => void rec.released.push(m),
    },
    state: (x: unknown) => void rec.states.push(x),
  } as unknown as WorkerCtx;
  return { ctx, rec };
}

const run = (ctx: WorkerCtx, model: string) =>
  launch(ctx, "worker", { id: "T-1" } as never, "/tmp", { engine: "qwen", model } as never, {} as never, {} as never, {} as never, undefined);

test("устаревший CLI → причина с командой обновления", async (t) => {
  const db = await setup(t, "0.4.1");
  const r = cliGate(db, "qwen", "qwen3.8-max");
  assert.equal(r, "CLI qwen 0.4.1 старее 0.5.0, нужной для модели qwen3.8-max. Обновить: npm i -g qwen");
});

test("подходящая версия, модель без требований, без модели → null", async (t) => {
  const db = await setup(t, "0.5.0");
  assert.equal(cliGate(db, "qwen", "qwen3.8-max"), null);
  const old = await setup(t, "0.4.1");
  assert.equal(cliGate(old, "qwen", "other-model"), null);
  assert.equal(cliGate(old, "qwen", undefined), null);
});

test("нераспознанная версия → null", async (t) => {
  const db = await setup(t, "dev-build");
  assert.equal(cliGate(db, "qwen", "qwen3.8-max"), null);
});

test("launch при устаревшем CLI: движок не вызван, причина на агенте, задача возвращена", async (t) => {
  const db = await setup(t, "0.4.1");
  const { ctx, rec } = fakeCtx(db);
  const res = await run(ctx, "qwen3.8-max");
  assert.equal(res.noAccount, true);
  assert.equal(res.runId, 0);
  assert.equal(res.exitCode, null);
  assert.equal(res.usage, null);
  const reason = rec.released[0]!;
  assert.match(reason, /CLI qwen 0\.4\.1 старее 0\.5\.0/);
  assert.deepEqual(rec.states, [{ reason }]);
  assert.deepEqual(rec.notes, [reason]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
});

test("launch при подходящем CLI проходит заслон (идёт к подготовке запуска)", async (t) => {
  const db = await setup(t, "0.5.0");
  const { ctx, rec } = fakeCtx(db);
  // заглушка ctx не годится для prepareJob: важно, что заслон не сработал
  await run(ctx, "qwen3.8-max").catch(() => {});
  assert.deepEqual(rec.released, []);
  assert.deepEqual(rec.states, []);
});

test("launch при нераспознанной версии проходит заслон", async (t) => {
  const db = await setup(t, "dev-build");
  const { ctx, rec } = fakeCtx(db);
  await run(ctx, "qwen3.8-max").catch(() => {});
  assert.deepEqual(rec.released, []);
});
