import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import {
  cliStatus,
  refreshCliVersions,
  resetCliVersions,
  startCliVersionCache,
  useCliRequirements,
} from "../src/engines/cli-versions.ts";
import { listAttention } from "../src/overview/attention.ts";
import { registerEngines } from "../src/api/engines.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import Fastify from "fastify";

const REQ = {
  claude: { update_command: "claude update", rules: [{ model_id: "opus*", min_version: "2.0.0" }] },
  qwen: { rules: [{ model_id: "qwen3.8-max", min_version: "1.2.0" }] },
};

function setup(t: { after: (f: () => void) => void }): DatabaseSync {
  const db = openDb(":memory:");
  useCliRequirements(REQ);
  resetCliVersions();
  t.after(() => {
    useCliRequirements(null);
    resetCliVersions();
  });
  return db;
}

function adapter(probe: () => Promise<{ installed: boolean; version?: string }>, calls?: { n: number }): EngineAdapter {
  return { name: "x", probe: async () => { if (calls) calls.n++; return probe(); } } as unknown as EngineAdapter;
}

function agent(db: DatabaseSync, name: string, engine: string, model: string): void {
  insertAgent(db, { name, role: "worker", engine, model, allowed_commands: [] });
}

const cliItems = (db: DatabaseSync) => listAttention(db, { runners: [] }).items.filter((i) => i.kind === "cli_outdated");

test("устаревшая версия → пункт cli_outdated и cliStatus", async (t) => {
  const db = setup(t);
  agent(db, "a1", "claude", "opus-9");
  await refreshCliVersions({ claude: adapter(async () => ({ installed: true, version: "1.9.9 (Claude Code)" })) });
  const s = cliStatus(db, "claude");
  assert.equal(s?.required, "2.0.0");
  const items = cliItems(db);
  assert.equal(items.length, 1);
  const i = items[0]!;
  assert.equal(i.project_id, 0);
  assert.equal(i.project_name, "");
  assert.equal(i.who, "claude");
  assert.equal(i.cli_installed, "1.9.9 (Claude Code)");
  assert.equal(i.cli_required, "2.0.0");
  assert.equal(i.cli_update_command, "claude update");
  assert.match(i.text, /1\.9\.9/);
  assert.match(i.text, /2\.0\.0/);
});

test("подходящая, нераспознанная версия, не установлен, нет агента с моделью → пункта нет", async (t) => {
  const db = setup(t);
  agent(db, "a1", "claude", "opus-9");
  agent(db, "a2", "qwen", "qwen3.8-max");
  const probes: Record<string, { installed: boolean; version?: string }> = {
    claude: { installed: true, version: "2.0.0" },
    qwen: { installed: false },
  };
  await refreshCliVersions({ claude: adapter(async () => probes.claude!), qwen: adapter(async () => probes.qwen!) });
  assert.equal(cliItems(db).length, 0);
  probes.claude = { installed: true, version: "nightly" };
  await refreshCliVersions({ claude: adapter(async () => probes.claude!) });
  assert.equal(cliItems(db).length, 0);
  // установлен и старый, но моделей этого движка у агентов нет
  const db2 = setup(t);
  await refreshCliVersions({ claude: adapter(async () => ({ installed: true, version: "0.1.0" })) });
  assert.equal(cliItems(db2).length, 0);
  assert.equal(cliStatus(db2, "claude"), null);
});

test("архивный агент модель не требует; пустой кэш — нет пункта", async (t) => {
  const db = setup(t);
  agent(db, "a1", "claude", "opus-9");
  assert.equal(cliItems(db).length, 0);
  db.prepare("UPDATE agents SET archived_at = '2026-12-01 10:00:00'").run();
  await refreshCliVersions({ claude: adapter(async () => ({ installed: true, version: "1.0.0" })) });
  assert.equal(cliItems(db).length, 0);
});

test("кэш: listAttention не вызывает probe; сброс убирает пункт", async (t) => {
  const db = setup(t);
  agent(db, "a1", "claude", "opus-9");
  const calls = { n: 0 };
  await refreshCliVersions({ claude: adapter(async () => ({ installed: true, version: "1.0.0" }), calls) });
  cliItems(db);
  cliItems(db);
  cliStatus(db, "claude");
  assert.equal(calls.n, 1);
  resetCliVersions("claude");
  assert.equal(cliItems(db).length, 0);
});

test("сбой probe не меняет кэш движка", async (t) => {
  const db = setup(t);
  agent(db, "a1", "claude", "opus-9");
  await refreshCliVersions({ claude: adapter(async () => ({ installed: true, version: "1.0.0" })) });
  await refreshCliVersions({ claude: adapter(async () => { throw new Error("boom"); }) });
  assert.equal(cliItems(db).length, 1);
});

test("startCliVersionCache: probe сразу и по таймеру, остановка", async (t) => {
  setup(t);
  const calls = { n: 0 };
  const stop = startCliVersionCache({ claude: adapter(async () => ({ installed: true, version: "2.0.0" }), calls) }, 20);
  t.after(stop);
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(calls.n >= 2, `probe ${calls.n}`);
  stop();
  const n = calls.n;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(calls.n, n);
});

test("GET /api/engines: outdated, required_version, update_command; подходящая — без полей", async (t) => {
  const db = setup(t);
  agent(db, "a1", "claude", "opus-9");
  agent(db, "a2", "qwen", "qwen3.8-max");
  const app = Fastify();
  t.after(() => app.close());
  registerEngines(app, {
    db,
    engines: {
      claude: adapter(async () => ({ installed: true, version: "1.0.0" })),
      qwen: adapter(async () => ({ installed: true, version: "1.2.0" })),
      codex: adapter(async () => ({ installed: false })),
    },
  });
  const res = await app.inject({ method: "GET", url: "/api/engines" });
  const list = res.json() as Array<Record<string, unknown>>;
  const by = Object.fromEntries(list.map((e) => [e.name as string, e]));
  assert.equal(by.claude!.outdated, true);
  assert.equal(by.claude!.required_version, "2.0.0");
  assert.equal(by.claude!.update_command, "claude update");
  assert.equal(by.qwen!.outdated, undefined);
  assert.equal(by.codex!.outdated, undefined);
});

test("qwen.probe: версия из --version; нет команды → не установлен", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createQwenAdapter } = await import("../src/engines/qwen.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-qwen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "qwen");
  fs.writeFileSync(bin, '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.2.3"\n', { mode: 0o755 });
  assert.deepEqual(await createQwenAdapter({ bin, env: process.env }).probe!(), { installed: true, version: "1.2.3" });
  const none = await createQwenAdapter({ bin: path.join(dir, "absent"), env: process.env }).probe!();
  assert.equal(none.installed, false);
});
