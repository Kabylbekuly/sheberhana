import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertRun } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { activeEngineFaults, engineFaulty } from "../src/db/engine-faults.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { pickAgent, pickCandidates } from "../src/runner/pick-agent.ts";
import type { PickInput } from "../src/runner/pick-agent.ts";
import { limitHit } from "../src/runner/worker-limit.ts";
import type { Launch } from "../src/runner/worker-limit.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

// Модель, которой нет у движка: одна ошибка «Unknown model» отключает пару на 6 часов, выбор её не берёт.

const UNKNOWN = 'Error: Unknown model "qwen4-max". Run qwen --list-models';

function setup() {
  const db = openDb(":memory:");
  const backend = getRoleByKey(db, "backend")!;
  const bad = insertAgent(db, { name: "bad", role: "worker", engine: "qwen", model: "qwen4-max", allowed_commands: [], role_id: backend.id });
  const good = insertAgent(db, { name: "good", role: "worker", engine: "qwen", model: "qwen3.8-max", allowed_commands: [], role_id: backend.id });
  return { db, bad, good };
}

function run(runId: number, endError: string, usage = false): Launch {
  return {
    exitCode: usage ? 0 : 1,
    usage: usage ? ({ type: "usage", input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0 } as unknown as Launch["usage"]) : null,
    seconds: 1,
    endError,
    runId,
  };
}

function pick(db: ReturnType<typeof openDb>) {
  const input: PickInput = {
    kind: "worker",
    task: { area: "SERVER", complexity: "normal" },
    project: { agent_pick: "rotate" },
    agents: pickCandidates(db, () => true),
    ruled: { engine: "qwen", model: "qwen3.8-max", level: "normal", base: "normal" },
    history: [],
  };
  return pickAgent(input);
}

test("«Unknown model»: одна ошибка помечает пару на 6 ч, выбор берёт агента с другой моделью, удачный запуск снимает", () => {
  const { db, bad, good } = setup();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-unknown-model-"));
  fs.rmSync(repo, { recursive: true, force: true });
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo }), "2026-11-25 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "a" }));
  const r1 = insertRun(db, { project_id: p.id, task_id: "SPR-1-SERVER-A", agent: "bad", role: "worker", engine: "qwen", model: "qwen4-max", started: "2026-12-11 10:00:00" });
  const ctx = { db, pid: p.id, name: "dev-1" } as unknown as WorkerCtx;

  assert.equal(activeEngineFaults(db).length, 0);
  limitHit(ctx, "qwen", run(r1.id, UNKNOWN), "SPR-1-SERVER-A");
  const faults = activeEngineFaults(db);
  assert.equal(faults.length, 1, "одна запись на пару");
  assert.equal(faults[0]!.engine, "qwen");
  assert.equal(faults[0]!.model, "qwen4-max");
  assert.match(faults[0]!.reason, /модель qwen4-max не известна движку qwen — отключена; проверьте --list-models и вход/);
  const hours = (Date.parse(faults[0]!.until.replace(" ", "T")) - Date.parse(faults[0]!.time.replace(" ", "T"))) / 3600_000;
  assert.equal(hours, 6);
  assert.equal(engineFaulty(db, "qwen", "qwen3.8-max"), false, "другая модель того же движка не задета");

  const cs = pickCandidates(db, () => true);
  assert.ok(cs.find((c) => c.agent.id === bad.id)!.limit_until, "помеченная пара пропускается");
  assert.equal(cs.find((c) => c.agent.id === good.id)!.limit_until, undefined);
  assert.equal(pick(db).agent?.agent.id, good.id);

  // обычная ошибка пометок не добавляет
  limitHit(ctx, "qwen", run(r1.id, "что-то другое"), "SPR-1-SERVER-A");
  assert.equal(activeEngineFaults(db).length, 1);

  // удачный запуск пары снимает пометку; без usage — не снимает
  const r2 = insertRun(db, { project_id: p.id, task_id: "SPR-1-SERVER-A", agent: "bad", role: "worker", engine: "qwen", model: "qwen4-max", started: "2026-12-11 11:00:00" });
  limitHit(ctx, "qwen", run(r2.id, ""), "SPR-1-SERVER-A");
  assert.equal(activeEngineFaults(db).length, 1, "без расхода пометка остаётся");
  const r3 = insertRun(db, { project_id: p.id, task_id: "SPR-1-SERVER-A", agent: "bad", role: "worker", engine: "qwen", model: "qwen4-max", started: "2026-12-11 12:00:00" });
  limitHit(ctx, "qwen", run(r3.id, "", true), "SPR-1-SERVER-A");
  assert.equal(activeEngineFaults(db).length, 0);
  assert.equal(pickCandidates(db, () => true).find((c) => c.agent.id === bad.id)!.limit_until, undefined);
});

test("pickCandidates: модель есть в каталоге, но не у движка агента — пропуск без записи в базу", () => {
  const { db } = setup();
  const backend = getRoleByKey(db, "backend")!;
  // claude-sonnet-5-5 принадлежит claude/anthropic, агент — на qwen
  const wrong = insertAgent(db, { name: "wrong", role: "worker", engine: "qwen", model: "claude-sonnet-5-5", allowed_commands: [], role_id: backend.id });
  const right = insertAgent(db, { name: "right", role: "worker", engine: "claude", model: "claude-sonnet-5-5", allowed_commands: [], role_id: backend.id });
  const cs = pickCandidates(db, () => true);
  assert.ok(cs.find((c) => c.agent.id === wrong.id)!.limit_until);
  assert.equal(cs.find((c) => c.agent.id === right.id)!.limit_until, undefined);
  assert.equal(activeEngineFaults(db).length, 0, "в базу ничего не пишется");
});
