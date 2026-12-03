import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema, DashboardSchema } from "@sheberhana/shared";
import type { Runner } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import {
  buildDashboard,
  countsByProject,
  lastEventByProject,
  projectState,
  usageByProject,
} from "../src/overview/projects.ts";

const NOW = new Date(2026, 10, 25, 15, 30, 45); // 2026-11-25 15:30:45 местного времени

function setup() {
  const db = openDb(":memory:");
  let minute = 0;
  const now = () => {
    const m = minute++;
    return `2026-11-25 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const board = createBoard({ db, bus: new EventBus(), now });
  const project = (name: string, path = `/tmp/${name}`) =>
    insertProject(db, CreateProjectSchema.parse({ name, path, check: "npm test" }), "2026-11-25 09:00").id;
  const mk = (pid: number, id: string) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: "x" }));
  return { db, board, project, mk };
}

function addRun(db: DatabaseSync, pid: number, started: string, tokens: number, cost: number): void {
  const run = insertRun(db, { project_id: pid, task_id: null, agent: "dev-1", role: "worker", engine: "claude", started });
  finishRun(db, run.id, { finished: started, status: "done", exit_code: 0, seconds: 10 });
  insertUsage(db, {
    run_id: run.id, status: "ok", turns: 1, input: tokens - 20, output: 10, cache_read: 5, cache_write: 5,
    cost_usd: cost, model: "sonnet",
  });
}

const exists = (p: string) => !p.includes("missing");

test("projectState: ошибка → работает → ждёт → отдыхает", () => {
  assert.equal(projectState({ pathExists: false, agents: 2, waiting: 3 }), "error");
  assert.equal(projectState({ pathExists: true, agents: 1, waiting: 3 }), "working");
  assert.equal(projectState({ pathExists: true, agents: 0, waiting: 3 }), "waiting");
  assert.equal(projectState({ pathExists: true, agents: 0, waiting: 0 }), "idle");
});

test("buildDashboard: состояния, счётчики, расход, последнее событие, порядок и итоги", () => {
  const { db, board, project, mk } = setup();
  const busy = project("busy");
  const wait = project("wait");
  const empty = project("empty");
  const gone = project("gone");
  const broken = project("broken", "/tmp/missing-dir");
  updateProject(db, gone, { archived: true });

  mk(busy, "SPR-1-A-ONE");
  mk(busy, "SPR-1-A-TWO");
  board.take(busy, "SPR-1-A-TWO", "dev-1");
  mk(wait, "SPR-1-B-ONE");
  board.note(wait, "SPR-1-B-ONE", "dev-2", "заметка");
  mk(gone, "SPR-1-C-ONE");
  // Неразмеченная старая строка: вид определяется по тексту.
  mk(broken, "SPR-1-D-ONE");
  db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text, kind) VALUES (?, ?, ?, ?, ?, '')").run(
    broken, "SPR-1-D-ONE", "2026-11-25 12:00", "dev-3", "ВОЗВРАЩЕНА С ПРОВЕРКИ: плохо",
  );

  addRun(db, busy, "2026-11-25 08:00:00", 100, 0.5);
  addRun(db, busy, "2026-11-24 23:59:59", 1000, 2); // вчера — не входит в today
  addRun(db, wait, "2026-11-25 00:00:00", 40, 0.25);
  addRun(db, gone, "2026-11-25 09:00:00", 500, 1);

  const runners: Runner[] = [
    { project_id: busy, name: "dev-1", task_id: "SPR-1-A-TWO", alive: true, idle: false, role: "worker", agent_id: 7, since: "2026-11-25 14:00:00" },
    { project_id: busy, name: "dev-9", task_id: null, alive: true, idle: true },
    { project_id: wait, name: "dev-2", task_id: null, alive: false, idle: true, reason: "остановлен" },
    { project_id: gone, name: "dev-5", task_id: null, alive: true, idle: true },
  ];
  const waiting = new Map([[wait, 2], [busy, 1]]);

  const d = buildDashboard(db, { runners, waiting, pathExists: exists, now: NOW });
  DashboardSchema.parse(d);

  assert.deepEqual(d.projects.map((p) => p.name), ["wait", "busy", "empty", "broken"]);
  const by = new Map(d.projects.map((p) => [p.name, p]));
  assert.equal(by.has("gone"), false);

  const b = by.get("busy")!;
  assert.equal(b.state, "working");
  assert.equal(b.path_exists, true);
  assert.deepEqual(b.counts, { draft: 0, new: 1, work: 1, review: 0, hold: 0, done: 0, old: 0 });
  assert.deepEqual(b.agents.map((a) => a.name), ["dev-1", "dev-9"]);
  assert.equal(b.agents[0]!.since, "2026-11-25 14:00:00");
  assert.equal(b.agents[0]!.role, "worker");
  assert.equal(b.agents[0]!.agent_id, 7);
  assert.equal(b.agents[1]!.since, "2026-11-25 15:30:45"); // без since — текущее время
  assert.equal(b.waiting, 1);
  assert.deepEqual(b.usage_today, { cost_usd: 0.5, tokens: 100 });
  assert.deepEqual(b.usage_total, { cost_usd: 2.5, tokens: 1100 });
  assert.equal(b.last_event!.kind, "take");
  assert.equal(b.last_event!.task_id, "SPR-1-A-TWO");
  assert.match(b.last_event!.time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/);

  const w = by.get("wait")!;
  assert.equal(w.state, "waiting");
  assert.equal(w.waiting, 2);
  assert.deepEqual(w.agents, []);
  assert.deepEqual(w.usage_today, { cost_usd: 0.25, tokens: 40 });
  assert.equal(w.last_event!.kind, "note");
  assert.equal(w.last_event!.who, "dev-2");
  assert.equal(w.last_event!.text, "заметка");

  const e = by.get("empty")!;
  assert.equal(e.state, "idle");
  assert.deepEqual(e.counts, { draft: 0, new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 });
  assert.deepEqual(e.usage_today, { cost_usd: 0, tokens: 0 });
  assert.deepEqual(e.usage_total, { cost_usd: 0, tokens: 0 });
  assert.equal(e.last_event, null);

  const x = by.get("broken")!;
  assert.equal(x.state, "error");
  assert.equal(x.path_exists, false);
  assert.deepEqual(x.last_event, {
    time: "2026-11-25 12:00:00", kind: "reject", who: "dev-3", text: "ВОЗВРАЩЕНА С ПРОВЕРКИ: плохо", task_id: "SPR-1-D-ONE",
  });

  assert.deepEqual(d.totals, {
    projects: 4, working: 1, waiting: 1, idle: 1, error: 1, agents: 2,
    usage_today: { cost_usd: 0.75, tokens: 140 },
  });
});

test("порядок внутри состояния: новые события сначала, затем по имени", () => {
  const { db, board, project, mk } = setup();
  const a = project("a");
  const z = project("z");
  const m = project("m");
  project("c");
  project("b");
  mk(a, "SPR-1-A-ONE");
  mk(z, "SPR-1-Z-ONE");
  mk(m, "SPR-1-M-ONE");
  board.note(a, "SPR-1-A-ONE", "dev-1", "позже всех");
  const d = buildDashboard(db, { runners: [], waiting: new Map(), pathExists: () => true, now: NOW });
  assert.deepEqual(d.projects.map((p) => p.name), ["a", "m", "z", "b", "c"]);
});

test("помощники: пустая база — пустые карты", () => {
  const { db } = setup();
  assert.equal(countsByProject(db).size, 0);
  assert.equal(usageByProject(db, "2026-11-25 00:00:00").size, 0);
  assert.equal(lastEventByProject(db).size, 0);
});

function countPrepares(n: number): number {
  const { db, board, project, mk } = setup();
  for (let i = 0; i < n; i++) {
    const pid = project(`p${i}`);
    mk(pid, `SPR-1-P-ONE${i}`);
    mk(pid, `SPR-1-P-TWO${i}`);
    board.note(pid, `SPR-1-P-ONE${i}`, "dev-1", "x");
    addRun(db, pid, "2026-11-25 10:00:00", 50, 0.1);
  }
  let calls = 0;
  const orig = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    calls++;
    return orig(sql);
  }) as typeof db.prepare;
  const d = buildDashboard(db, { runners: [], waiting: new Map(), pathExists: () => true, now: NOW });
  assert.equal(d.projects.length, n);
  return calls;
}

test("без N+1: число запросов не зависит от числа проектов", () => {
  const two = countPrepares(2);
  const twenty = countPrepares(20);
  assert.equal(two, twenty);
  assert.ok(two <= 4, `запросов ${two}`);
});
