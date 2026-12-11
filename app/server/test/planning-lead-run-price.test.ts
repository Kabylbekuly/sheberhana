import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertModel } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { getUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { runLead } from "../src/planning/lead-run.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-lead-price-")));
  fs.mkdirSync(path.join(root, "repo"));
  const db = openDb(":memory:");
  const project = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: path.join(root, "repo"), check: "true", review: false }),
    "2026-12-11 10:00",
  );
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, db, pid: project.id };
}

/** Движок без цены (как codex): usage с cost_usd = 0 и ненулевыми токенами. */
function adapterWithCost(cost: number): EngineAdapter {
  return {
    async *run(): AsyncGenerator<EngineEvent> {
      yield { type: "text", text: "готово" };
      yield {
        type: "usage",
        status: "ok",
        turns: 1,
        input: 100000,
        output: 20000,
        cache_read: 0,
        cache_write: 0,
        cost_usd: cost,
        model: "gpt-price-test",
      };
      yield { type: "end", exit_code: 0 };
    },
  } as unknown as EngineAdapter;
}

async function lead(s: ReturnType<typeof setup>, adapter: EngineAdapter) {
  return runLead(
    { db: s.db, bus: new EventBus() },
    {
      project_id: s.pid,
      adapter,
      engine: "codex",
      model: "gpt-price-test",
      agent: "lead",
      cwd: path.join(s.root, "repo"),
      prompt: "план",
      maxTurns: 5,
      mainBranch: "main",
      signal: new AbortController().signal,
    },
  );
}

test("lead на движке без цены: usage посчитан по каталогу моделей", async (t) => {
  const s = setup(t);
  insertModel(s.db, {
    provider: "openai",
    model_id: "gpt-price-test",
    connection: "cli",
    price_input: 1.1,
    price_output: 3.3,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  const res = await lead(s, adapterWithCost(0));
  assert.equal(res.outcome, "ok");
  const u = getUsage(s.db, res.run.id);
  assert.ok(u);
  assert.equal(u.cost_source, "catalog");
  // 100000 × 1.1 / 1e6 + 20000 × 3.3 / 1e6 = 0.11 + 0.066
  assert.equal(u.cost_usd, 0.176);
  assert.equal(res.usage?.cost_source, "catalog");
});

test("lead: цену, что сообщил движок, не перезаписываем", async (t) => {
  const s = setup(t);
  insertModel(s.db, {
    provider: "openai",
    model_id: "gpt-price-test",
    connection: "cli",
    price_input: 1.1,
    price_output: 3.3,
    price_cache_read: 0,
    price_cache_write: 0,
  });
  const res = await lead(s, adapterWithCost(0.42));
  const u = getUsage(s.db, res.run.id);
  assert.ok(u);
  // источник «engine» getUsage не показывает; главное — это не «catalog» и цена не пересчитана
  assert.notEqual(u.cost_source, "catalog");
  assert.notEqual(u.cost_source, "none");
  assert.equal(u.cost_usd, 0.42);
});

test("lead: модели нет в каталоге — цены нет (none)", async (t) => {
  const s = setup(t);
  const res = await lead(s, adapterWithCost(0));
  const u = getUsage(s.db, res.run.id);
  assert.ok(u);
  assert.equal(u.cost_source, "none");
  assert.equal(u.cost_usd, 0);
});
