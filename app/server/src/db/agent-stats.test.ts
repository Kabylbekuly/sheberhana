import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { AgentStatsSchema, CreateProjectSchema } from "@sheberhana/shared";
import type { AgentState, Task } from "@sheberhana/shared";
import { agentStats } from "./agent-stats.ts";
import { recordTransition } from "./agent-transitions.ts";
import { openDb } from "./index.ts";
import { insertProject } from "./projects.ts";
import { finishRun, insertRun, insertUsage } from "./runs.ts";
import { addEvent, insertTask } from "./tasks.ts";

const T0 = "2026-12-11 10:00";

function mkTask(pid: number, id: string, area: string, status: Task["status"] = "done"): Task {
  return {
    id, project_id: pid, title: id, sprint: 1, area, priority: "P2", status, owner: null, branch: `task/${id}`,
    scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
  } as unknown as Task;
}

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-stats" }), T0).id;
  return { db, p };
}

function run(db: DatabaseSync, p: number, taskId: string | null, agent: string, engine: string, cost: number, steps: [AgentState, string][], finished?: string) {
  const r = insertRun(db, { project_id: p, task_id: taskId, agent, role: "worker", engine, started: "2026-12-11 10:00:00" });
  insertUsage(db, { run_id: r.id, status: "ok", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: cost, model: "m" });
  for (const [s, at] of steps) recordTransition(db, r.id, s, at);
  if (finished) finishRun(db, r.id, { finished, status: "done", exit_code: 0, seconds: 0 });
  return r;
}

test("интервалы: работа, ожидание, простой до конца запуска", () => {
  const { db, p } = setup();
  run(db, p, null, "a1", "claude", 0, [
    ["working", "2026-12-11 10:00:00"],
    ["permission", "2026-12-11 10:00:10"],
    ["working", "2026-12-11 10:00:15"],
    ["question", "2026-12-11 10:00:25"],
    ["working", "2026-12-11 10:00:30"],
    ["finished", "2026-12-11 10:00:40"],
  ], "2026-12-11 10:01:00");
  const s = agentStats(db, "all");
  AgentStatsSchema.parse(s);
  assert.deepEqual(s.by_agent, [{ key: "a1", work_s: 30, wait_s: 10, idle_s: 20, runs: 1 }]);
  assert.deepEqual(s.by_engine, [{ key: "claude", work_s: 30, wait_s: 10, idle_s: 20, runs: 1 }]);
});

test("открытый запуск тянется до «сейчас», запуск без переходов не входит", () => {
  const { db, p } = setup();
  run(db, p, null, "a1", "claude", 0, [["working", "2026-12-11 10:00:00"]]);
  run(db, p, null, "a2", "claude", 0, []);
  const s = agentStats(db, "all", undefined, new Date("2026-12-11T10:00:30"));
  assert.equal(s.by_agent.length, 1);
  assert.equal(s.by_agent[0]!.work_s, 30);
  assert.equal(s.by_engine[0]!.runs, 1);
});

test("пустой период и фильтр проекта", () => {
  const { db, p } = setup();
  assert.deepEqual(agentStats(db, "all"), { period: "all", by_agent: [], by_engine: [], by_area: [] });
  run(db, p, null, "a1", "claude", 0, [["working", "2026-12-11 10:00:00"]], "2026-12-11 10:00:05");
  assert.equal(agentStats(db, "all", p + 1).by_agent.length, 0);
  assert.equal(agentStats(db, "all", p).by_agent.length, 1);
  // запуск декабря не попадает в прошлую неделю
  assert.equal(agentStats(db, "prev_week", p, new Date("2026-12-30T10:00:00")).by_agent.length, 0);
});

test("область: доля без возврата и средняя стоимость", () => {
  const { db, p } = setup();
  for (const id of ["SPR-1-SERVER-T1", "SPR-1-SERVER-T2", "SPR-1-SERVER-T3"]) insertTask(db, mkTask(p, id, "SERVER", id === "SPR-1-SERVER-T3" ? "work" : "done"), "");
  run(db, p, "SPR-1-SERVER-T1", "a1", "claude", 1, []);
  run(db, p, "SPR-1-SERVER-T2", "a1", "claude", 2, []);
  run(db, p, "SPR-1-SERVER-T2", "a1", "claude", 3, []); // второй воркер-запуск — возврат
  run(db, p, "SPR-1-SERVER-T3", "a1", "claude", 0, []);
  insertTask(db, mkTask(p, "SPR-1-SERVER-T4", "WEB", "done"), "");
  run(db, p, "SPR-1-SERVER-T4", "a2", "claude", 4, []);
  addEvent(db, p, "SPR-1-SERVER-T4", T0, "lead", "отклонено", "reject");
  const s = agentStats(db, "all");
  AgentStatsSchema.parse(s);
  assert.deepEqual(s.by_area, [
    { area: "SERVER", tasks: 3, done_tasks: 2, no_return_tasks: 1, no_return_share: 0.5, avg_cost_usd: 2 },
    { area: "WEB", tasks: 1, done_tasks: 1, no_return_tasks: 0, no_return_share: 0, avg_cost_usd: 4 },
  ]);
});

test("область без закрытых задач: доля null", () => {
  const { db, p } = setup();
  insertTask(db, mkTask(p, "SPR-1-SERVER-T1", "SERVER", "work"), "");
  run(db, p, "SPR-1-SERVER-T1", "a1", "claude", 1, []);
  const row = agentStats(db, "all").by_area[0]!;
  assert.equal(row.no_return_share, null);
  assert.equal(row.avg_cost_usd, 1);
});
