import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { budgetOver, fmtUsd } from "../src/core/budget.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { hitMaxTurns, maxTurnsReason, runWorker } from "../src/runner/worker.ts";
import { escalate, historyItems } from "../src/routing/escalate.ts";

const START = "2000-01-01 00:00:00";

// ---------- суммы в причине потолка расхода ----------

test("budgetOver: суммы меньше $0.10 — с 4 знаками, остальные — центами", () => {
  assert.equal(budgetOver({ cost_usd: 0.0123, tokens: 0 }, { usd: 0.004 }, START), `потрачено $0.0123 из $0.0040 с ${START}`);
  assert.equal(budgetOver({ cost_usd: 0.25, tokens: 0 }, { usd: 0.004 }, START), `потрачено $0.25 из $0.0040 с ${START}`);
  assert.equal(budgetOver({ cost_usd: 0.5, tokens: 0 }, { usd: 0.3 }, START), `потрачено $0.50 из $0.30 с ${START}`);
  assert.equal(budgetOver({ cost_usd: 0.004, tokens: 0 }, { usd: 0.004 }, START), null);
  assert.equal(fmtUsd(0), "0.0000");
  assert.equal(fmtUsd(0.1), "0.10");
  assert.equal(fmtUsd(0.0999), "0.0999");
});

// ---------- потолок ходов ----------

test("hitMaxTurns и текст пояснения", () => {
  assert.equal(hitMaxTurns({ status: "error_max_turns" }), true);
  assert.equal(hitMaxTurns({ status: "ok" }), false);
  assert.equal(hitMaxTurns({ status: "error_during_execution" }), false);
  assert.equal(hitMaxTurns(null), false);
  assert.equal(
    maxTurnsReason(80, "worker"),
    "упёрся в потолок ходов (80), работа в рабочей копии сохранена — подними max_turns или разрежь задачу",
  );
  assert.equal(maxTurnsReason(40, "reviewer"), "упёрся в потолок ходов (40) — подними max_turns или разрежь задачу");
});

function adapter(status: string): EngineAdapter {
  const usage: Extract<EngineEvent, { type: "usage" }> = {
    type: "usage",
    status,
    turns: 7,
    input: 10,
    output: 5,
    cache_read: 0,
    cache_write: 0,
    cost_usd: 0.003,
    model: "m",
  };
  return {
    name: "fake",
    run: async function* () {
      yield usage;
      yield { type: "end", exit_code: status === "ok" ? 0 : 1 };
    },
  };
}

async function runOne(t: { after: (fn: () => void) => void }, status: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-limit-reasons-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const id = "SPR-1-A-TURNS";
  board.create(p.id, CreateTaskSchema.parse({ id, title: id, scope: ["src/"], max_turns: 7 }));
  await runWorker({
    db,
    board,
    bus,
    projectId: p.id,
    name: "w1",
    engine: "fake",
    engines: { fake: adapter(status) },
    review: false,
    budget: {},
    runStart: START,
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
  });
  return { db, pid: p.id, task: getTask(db, p.id, id)! };
}

test("запуск кончился error_max_turns — причина паузы называет потолок ходов и что поменять", async (t) => {
  const { task } = await runOne(t, "error_max_turns");
  assert.equal(task.status, "hold");
  assert.equal(
    task.hold_reason,
    "w1 завершился, не закрыв задачу: упёрся в потолок ходов (7), работа в рабочей копии сохранена — подними max_turns или разрежь задачу",
  );
});

test("обычный незакрытый запуск — прежняя причина без слов о потолке", async (t) => {
  const { task } = await runOne(t, "ok");
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "w1 завершился, не закрыв задачу");
});

test("пауза на потолке ходов по-прежнему считается неудачной попыткой для повышения модели", () => {
  const items = historyItems([
    { event_id: 1, kind: "note", text: "модель", run_id: 1, run_role: "worker", run_complexity: "normal", run_source: "global_rule" },
    {
      event_id: 2,
      kind: "hold_auto",
      text: `HOLD: w1 завершился, не закрыв задачу: ${maxTurnsReason(7, "worker")}`,
      run_id: null,
      run_role: null,
      run_complexity: null,
      run_source: null,
    },
  ]);
  const first = items[0];
  assert.ok(first && first.type === "attempt");
  assert.equal(first.attempt.outcome, "failed");
  assert.equal(escalate("normal", items, 1).raises.length, 1);
});
