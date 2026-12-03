import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DEFAULT_ENGINE_LIMIT } from "@sheberhana/shared";
import type { Task, UsageRow, UsageSummary } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { buildQuota, engineWeekSnapshots, saveLimitSnapshots, setEngineLimits } from "../src/db/quota.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage, usageSummary } from "../src/db/runs.ts";
import { insertTask } from "../src/db/tasks.ts";

const T0 = "2026-11-25 09:00";
// корневая задача A с подзадачей A1 и отдельная задача B
const A = "SPR-1-SERVER-A";
const A1 = "SPR-1-SERVER-A_1";
const B = "SPR-2-SERVER-B";

function mkTask(pid: number, id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: pid,
    title: "Заголовок",
    sprint: 28,
    area: "SERVER",
    priority: "P1",
    status: "new",
    branch: `task/${id}`,
    scope: ["a/b.ts"],
    depends_on: [],
    check: "npm test",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: T0,
    updated: T0,
    ...extra,
  };
}

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha", check: "npm test" }), T0).id;
  insertTask(db, mkTask(pid, A), "");
  insertTask(db, mkTask(pid, A1, { parent_id: A }), "");
  insertTask(db, mkTask(pid, B), "");
  // лимит claude по неделе в USD: оценка для запусков без снимка
  setEngineLimits(db, { engines: { claude: { ...DEFAULT_ENGINE_LIMIT, week_usd: 10 } } });
  const run = (taskId: string | null, started: string, cost: number, engine = "claude"): number => {
    const r = insertRun(db, {
      project_id: pid, task_id: taskId, agent: "dev-1", role: "worker", engine, started,
    });
    finishRun(db, r.id, { finished: started, status: "done", exit_code: 0, seconds: 10 });
    insertUsage(db, {
      run_id: r.id, status: "ok", turns: 1, input: 100, output: 10, cache_read: 0, cache_write: 0, cost_usd: cost, model: "sonnet",
    });
    return r.id;
  };
  return { db, pid, run };
}

const near = (a: number | null | undefined, b: number) => {
  assert.ok(a !== null && a !== undefined, `значение есть (ожидали ${b})`);
  assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);
};

test("снимок движка: процент и сброс недели из снимка, source engine", () => {
  const { db, run } = setup();
  run(B, "2026-11-27 11:00:00", 2);
  const now = new Date(2026, 10, 27, 12, 0, 0);
  // без снимка: оценка по лимиту 10 USD — 2 USD = 20%
  let week = buildQuota(db, now).engines.find((e) => e.engine === "claude")!.week;
  assert.equal(week.source, "estimate");
  near(week.used_pct, 20);
  near(week.left_pct, 80);

  saveLimitSnapshots(db, "claude", 1, [{ window: "seven_day", utilization: 0.66, resets_at: "2026-12-04 10:00:00" }], "2026-11-27 11:30:00");
  week = buildQuota(db, now).engines.find((e) => e.engine === "claude")!.week;
  assert.equal(week.source, "engine");
  assert.equal(week.resets_at, "2026-12-04 10:00:00");
  assert.equal(week.since, "2026-11-27 10:00:00");
  near(week.used_pct, 66);
  near(week.left_pct, 34);
});

test("engineWeekSnapshots: по одной неделе на сброс, доля — последний снимок", () => {
  const { db } = setup();
  saveLimitSnapshots(db, "claude", null,[{ window: "seven_day", utilization: 0.3, resets_at: "2026-12-04 10:00:00" }], "2026-11-28 09:00:00");
  saveLimitSnapshots(db, "claude", null,[{ window: "seven_day", utilization: 0.5, resets_at: "2026-12-04 10:00:00" }], "2026-11-29 09:00:00");
  saveLimitSnapshots(db, "claude", null,[{ window: "five_hour", utilization: 0.9, resets_at: "2026-11-27 15:00:00" }], "2026-11-29 09:00:00");
  const weeks = engineWeekSnapshots(db, "claude");
  assert.equal(weeks.length, 1);
  assert.equal(weeks[0]!.resets_at, "2026-12-04 10:00:00");
  assert.equal(weeks[0]!.since, "2026-11-27 10:00:00");
  near(weeks[0]!.utilization, 0.5);
});

test("usageSummary: проценты недели по разрезам сходятся с долей снимка", () => {
  const { db, pid, run } = setup();
  const now = new Date(2026, 10, 27, 12, 0, 0);
  // прошлая неделя без снимка: 5 USD из лимита 10 → 50% по оценке
  run(B, "2026-11-20 12:00:00", 5);
  // текущая неделя по снимку 66%: веса 3 + 1 (подзадача) + 4 = 8
  run(A, "2026-11-28 09:00:00", 3);
  run(A1, "2026-11-29 09:00:00", 1);
  run(B, "2026-11-27 11:00:00", 4);
  saveLimitSnapshots(db, "claude", 1, [{ window: "seven_day", utilization: 0.66, resets_at: "2026-12-04 10:00:00" }], "2026-11-27 11:30:00");

  const week = usageSummary(db, "project", pid, undefined, "week", now);
  assert.equal(week.rows.length, 1);
  near(week.rows[0]!.week_pct, 66);
  assert.equal(week.rows[0]!.estimate, false);
  near(week.total.week_pct, 66);
  assert.equal(week.total.runs, 3);

  const feature = usageSummary(db, "feature", pid, undefined, "week", now);
  const byKey = new Map(feature.rows.map((r: UsageRow) => [r.key, r]));
  // корневая задача с подзадачей: A (A и подзадача) — (3+1)/8 × 66
  assert.equal(byKey.get(A)?.runs, 2);
  near(byKey.get(A)?.week_pct, 33);
  near(byKey.get(B)?.week_pct, 33);
  near(feature.total.week_pct, 66);
  assert.equal(byKey.has(A1), false);

  const perRun = usageSummary(db, "run", pid, undefined, "week", now);
  assert.equal(perRun.rows.length, 3);
  near(perRun.total.week_pct, 66);

  const tasks = usageSummary(db, "task", pid, undefined, "week", now);
  assert.deepEqual(tasks.rows.map((r: UsageRow) => r.key).sort(), [A, A1, B]);

  // прошлая неделя: одна оценка 50%, помечена как оценка
  const prev = usageSummary(db, "engine", undefined, undefined, "prev_week", now);
  near(prev.total.week_pct, 50);
  assert.equal(prev.total.estimate, true);

  const all = usageSummary(db, "engine", undefined, undefined, "all", now);
  assert.equal(all.total.runs, 4);
  near(all.total.week_pct, 116);
});

test("usageSummary: без лимита и снимков week_pct null; чужой проект — пустые строки", () => {
  const { db, pid, run } = setup();
  setEngineLimits(db, { engines: {} });
  run(B, "2026-11-28 09:00:00", 2);
  const s: UsageSummary = usageSummary(db, "task", pid, undefined, "week", new Date(2026, 10, 27, 12, 0, 0));
  assert.equal(s.rows[0]!.week_pct, null);
  assert.equal(s.total.week_pct, null);
  assert.equal(usageSummary(db, "task", pid + 1, undefined, "week").rows.length, 0);
});
