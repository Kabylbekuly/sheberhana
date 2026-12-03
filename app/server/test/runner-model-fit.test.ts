import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listEvents } from "../src/db/tasks.ts";
import { listModels } from "../src/db/agents.ts";
import { listRuns } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import { fitModel } from "../src/runner/model-fit.ts";

// Модель чужого провайдера не уходит в запуск: сбрасывается до старта с заметкой в журнале.

const ID = "SPR-1-A-FIT";
const NOTE = "модель claude-opus-5-5 не для движка codex — запуск на модели движка по умолчанию";

test("fitModel: модель другого провайдера на codex сброшена", () => {
  const db = openDb(":memory:");
  assert.deepEqual(fitModel(listModels(db), "codex", "claude-opus-5-5"), { dropped: "claude-opus-5-5" });
});

test("fitModel: модель самого движка остаётся", () => {
  const db = openDb(":memory:");
  assert.deepEqual(fitModel(listModels(db), "codex", "gpt-6-astra"), { model: "gpt-6-astra" });
  assert.deepEqual(fitModel(listModels(db), "claude", "claude-opus-5-5"), { model: "claude-opus-5-5" });
});

test("fitModel: модели нет в каталоге — остаётся; модели нет вовсе — пусто", () => {
  const db = openDb(":memory:");
  assert.deepEqual(fitModel(listModels(db), "codex", "gpt-7-new"), { model: "gpt-7-new" });
  assert.deepEqual(fitModel([], "codex", "claude-opus-5-5"), { model: "claude-opus-5-5" });
  assert.deepEqual(fitModel(listModels(db), "codex", undefined), {});
});

async function setup(t: { after: (fn: () => void) => void }, model: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fit-")));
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
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(p.id, CreateTaskSchema.parse({ id: ID, title: ID, scope: [`src/${ID}/`], engine: "codex", model }));
  return { db, board, pid: p.id };
}

/** Поддельный codex: запоминает модель задания и останавливает цикл исполнителя. */
function fakeCodex(models: (string | undefined)[], stop: () => void): EngineAdapter {
  return {
    name: "codex",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        models.push(job.model);
        stop();
      }
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

async function runOnce(t: { after: (fn: () => void) => void }, model: string) {
  const s = await setup(t, model);
  const ac = new AbortController();
  const models: (string | undefined)[] = [];
  await runWorker({
    db: s.db,
    board: s.board,
    bus: new EventBus(),
    projectId: s.pid,
    name: "w1",
    engine: "codex",
    engines: { codex: fakeCodex(models, () => ac.abort()) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: ac.signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
  });
  const texts = listEvents(s.db, s.pid, ID).map((e) => e.text);
  return { ...s, models, texts };
}

test("запуск на codex с моделью задачи claude-opus-5-5: задание без модели, заметка в журнале", async (t) => {
  const r = await runOnce(t, "claude-opus-5-5");
  assert.deepEqual(r.models, [undefined]);
  assert.ok(r.texts.includes(NOTE), r.texts.join("\n"));
  const runs = listRuns(r.db, { projectId: r.pid, taskId: ID });
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.model ?? null, null, "запись запуска без чужой модели");
});

test("запуск на codex со своей моделью: модель уходит в задание, заметки нет", async (t) => {
  const r = await runOnce(t, "gpt-6-astra");
  assert.deepEqual(r.models, ["gpt-6-astra"]);
  assert.ok(!r.texts.some((x) => x.includes("не для движка")), r.texts.join("\n"));
});
