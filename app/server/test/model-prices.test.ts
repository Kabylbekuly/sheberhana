import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getUsage, insertRun, insertUsage } from "../src/db/runs.ts";
import { listModels, updateModel } from "../src/db/agents.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { catalogCost, priceUsage, usageLine } from "../src/core/budget.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import { complexityUsage } from "../src/routing/report.ts";

const MODEL_VERSION = MIGRATIONS.find((m) => m.name === "model_prices")!.version;

const OPUS = { price_input: 4, price_output: 20, price_cache_read: 0.2, price_cache_write: 5 };
const ZERO = { price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 };

test("priceUsage: цена движка остаётся, ноль по каталогу, без цены — none", () => {
  const tok = { input: 1000, output: 500, cache_read: 2000, cache_write: 100 };
  assert.deepEqual(priceUsage({ ...tok, cost_usd: 0.3 }, OPUS), { cost_usd: 0.3, cost_source: "engine" });
  // (1000*4 + 500*20 + 2000*0.2 + 100*5) / 1e6 = 0.0149
  assert.deepEqual(priceUsage({ ...tok, cost_usd: 0 }, OPUS), { cost_usd: 0.0149, cost_source: "catalog" });
  assert.deepEqual(priceUsage({ ...tok, cost_usd: 0 }, ZERO), { cost_usd: 0, cost_source: "none" });
  assert.deepEqual(priceUsage({ ...tok, cost_usd: 0 }, undefined), { cost_usd: 0, cost_source: "none" });
  assert.deepEqual(priceUsage({ input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 }, OPUS), { cost_usd: 0, cost_source: "none" });
  assert.equal(catalogCost({ input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 }, OPUS), 4);
});

test("usageLine дописывает «по каталогу» только для цены по каталогу", () => {
  const u = { run_id: 1, status: "ok", turns: 2, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.5, model: "m" };
  assert.ok(usageLine("codex", { ...u, cost_source: "catalog" }, 60).includes("$0.5 по каталогу ·"));
  assert.ok(!usageLine("codex", { ...u, cost_source: "engine" }, 60).includes("по каталогу"));
  assert.ok(!usageLine("codex", u, 60).includes("по каталогу"));
});

test("insertUsage: источник цены по умолчанию — engine или none", () => {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "d", path: "/tmp/x" }), "2026-11-28 10:00");
  const mkRun = () =>
    insertRun(db, { project_id: p.id, task_id: null, agent: "a", role: "worker", engine: "codex", model: "gpt-6-astra", started: "2026-11-28 10:00:00" } as never);
  const base = { status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, model: "gpt-6-astra" };
  const r1 = mkRun();
  insertUsage(db, { run_id: r1.id, ...base, cost_usd: 0.1 });
  assert.equal(getUsage(db, r1.id)!.cost_source, undefined); // цена движка — форма ответа как прежде
  assert.equal((db.prepare("SELECT cost_source FROM usage WHERE run_id = ?").get(r1.id) as { cost_source: string }).cost_source, "engine");
  const r2 = mkRun();
  insertUsage(db, { run_id: r2.id, ...base, cost_usd: 0 });
  assert.equal(getUsage(db, r2.id)!.cost_source, "none");
});

test("миграция: цены в каталоге, старые записи пересчитаны, ручные цены и цены Claude не тронуты", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, MODEL_VERSION - 1));
  // до миграции у всех моделей нули
  assert.ok(listModels(db).every((m) => m.price_input === 0 && m.price_output === 0));
  // владелец вписал цену Haiku руками
  const haiku = listModels(db).find((m) => m.model_id === "claude-haiku-5-5")!;
  updateModel(db, haiku.id, { price_input: 7 });

  const p = insertProject(db, CreateProjectSchema.parse({ name: "d", path: "/tmp/x" }), "2026-11-28 10:00");
  const run = (engine: string, model: string) =>
    // схема ещё до миграции аккаунтов: колонки account_id нет, поэтому insertRun не годится
    Number(
      db
        .prepare("INSERT INTO runs (project_id, task_id, agent, role, engine, model, started, status) VALUES (?, NULL, 'a', 'worker', ?, ?, '2026-11-28 10:00:00', 'running')")
        .run(p.id, engine, model).lastInsertRowid,
    );
  const put = (id: number, model: string, cost: number, tokens: [number, number, number, number] = [1_000_000, 100_000, 0, 0]) =>
    db
      .prepare("INSERT INTO usage (run_id, status, turns, input, output, cache_read, cache_write, cost_usd, model) VALUES (?, 'ok', 1, ?, ?, ?, ?, ?, ?)")
      .run(id, ...tokens, cost, model);
  const codex = run("codex", "gpt-6-astra");
  const agy = run("antigravity", "gemini-4-argon-high");
  const claudeReal = run("claude", "claude-opus-5-5");
  const claudeZero = run("claude", "claude-opus-5-5");
  const noTokens = run("codex", "gpt-6-astra");
  const unknownModel = run("codex", "gpt-unknown");
  put(codex, "gpt-6-astra", 0);
  put(agy, "gemini-4-argon-high", 0);
  put(claudeReal, "claude-opus-5-5", 1.5);
  put(claudeZero, "claude-opus-5-5", 0, [0, 0, 0, 0]);
  put(noTokens, "gpt-6-astra", 0, [0, 0, 0, 0]);
  put(unknownModel, "gpt-unknown", 0);

  migrate(db);

  const price = (id: string) => listModels(db).find((m) => m.model_id === id)!;
  assert.deepEqual(
    [price("gpt-6-astra").price_input, price("gpt-6-astra").price_output, price("gpt-6-astra").price_cache_read, price("gpt-6-astra").price_cache_write],
    [10, 50, 1, 12.5],
  );
  assert.equal(price("claude-opus-5-5").price_output, 20);
  assert.equal(price("gemini-4-argon-high").price_input, 2);
  assert.equal(price("gemini-3.8-flash-medium").price_output, 3.75);
  assert.equal(price("gemini-4-hydrogen-high").price_cache_read, 0.135);
  assert.equal(price("gemini-4-carbon-high").price_input, 1.5);
  assert.equal(price("claude-sonnet-5-5").price_input, 2);
  // руками введённая цена Haiku не тронута
  assert.equal(price("claude-haiku-5-5").price_input, 7);
  assert.equal(price("claude-haiku-5-5").price_output, 0);
  // Fable и Neon — открытой цены нет
  for (const id of ["claude-fable-5-2", "gemini-4-neon-high"]) {
    const m = price(id);
    assert.deepEqual([m.price_input, m.price_output, m.price_cache_read, m.price_cache_write], [0, 0, 0, 0]);
  }

  // 1 млн входа × 10 + 0.1 млн выхода × 50 = 15
  assert.deepEqual([getUsage(db, codex)!.cost_usd, getUsage(db, codex)!.cost_source], [15, "catalog"]);
  // 1 × 2 + 0.1 × 10 = 3
  assert.deepEqual([getUsage(db, agy)!.cost_usd, getUsage(db, agy)!.cost_source], [3, "catalog"]);
  assert.deepEqual([getUsage(db, claudeReal)!.cost_usd, getUsage(db, claudeReal)!.cost_source], [1.5, undefined]);
  assert.equal((db.prepare("SELECT cost_source FROM usage WHERE run_id = ?").get(claudeReal) as { cost_source: string }).cost_source, "engine");
  assert.deepEqual([getUsage(db, claudeZero)!.cost_usd, getUsage(db, claudeZero)!.cost_source], [0, "none"]);
  assert.deepEqual([getUsage(db, noTokens)!.cost_usd, getUsage(db, noTokens)!.cost_source], [0, "none"]);
  assert.deepEqual([getUsage(db, unknownModel)!.cost_usd, getUsage(db, unknownModel)!.cost_source], [0, "none"]);

  // повторный вызов — без изменений
  assert.deepEqual(migrate(db), { from: MIGRATIONS.length, to: MIGRATIONS.length });
  assert.equal(getUsage(db, codex)!.cost_usd, 15);
});

test("отчёт по сложности считает ту же формулу, что запись расхода", () => {
  const db = openDb(":memory:");
  const report = complexityUsage(db);
  // нет запусков — токенов нет, оценка «всё на сильной модели» нулевая, но цены Opus в каталоге есть
  assert.equal(report.strong.cost_usd, 0);
  assert.equal(report.strong.note?.startsWith("оценка"), true);
});

async function workerSetup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-prices-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "! grep -q bad shared.txt" }), "2026-11-28 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  return { db, board, bus, pid: p.id };
}

/** Движок, который ведёт себя как fake, но сообщает нулевую цену и заданную модель (как Codex). */
function zeroCostEngine(name: string, model: string): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 10 });
  return {
    name,
    run(job) {
      const src = fake.run(job);
      return (async function* (): AsyncIterable<EngineEvent> {
        for await (const ev of src) yield ev.type === "usage" ? { ...ev, cost_usd: 0, model } : ev;
      })();
    },
  };
}

for (const [engine, model, expected] of [
  // fake-usage: вход 100, выход 50, чтение кэша 1000, запись кэша 200
  ["codex", "gpt-6-astra", (100 * 10 + 50 * 50 + 1000 * 1 + 200 * 12.5) / 1e6],
  ["antigravity", "gemini-4-argon-high", (100 * 2 + 50 * 10 + 1000 * 0.1) / 1e6],
] as const) {
  test(`запуск на ${engine} с нулевой ценой от движка: цена по каталогу, cost_source = catalog`, async (t) => {
    const s = await workerSetup(t);
    s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "x", scope: ["src/a/"] }));
    const logs: string[] = [];
    await runWorker({
      db: s.db,
      board: s.board,
      bus: s.bus,
      projectId: s.pid,
      name: "w1",
      engine,
      engines: { [engine]: zeroCostEngine(engine, model) },
      review: false,
      budget: {},
      runStart: "2000-01-01 00:00:00",
      pollMs: 20,
      signal: new AbortController().signal,
      peers: () => [],
      setIdle: () => {},
      onDone: async () => {},
      log: (l) => logs.push(l),
    });
    const run = s.db.prepare("SELECT id FROM runs WHERE project_id = ?").get(s.pid) as { id: number };
    const u = getUsage(s.db, run.id)!;
    assert.ok(u.cost_usd > 0);
    assert.equal(u.cost_usd, Math.round(expected * 10000) / 10000);
    assert.equal(u.cost_source, "catalog");
    const task = getTask(s.db, s.pid, "SPR-1-A-ONE")!;
    assert.ok(task.cost > 0 || u.cost_usd < 0.005);
    assert.ok(listEvents(s.db, s.pid, "SPR-1-A-ONE").some((e) => e.text.includes("по каталогу")));
  });
}
