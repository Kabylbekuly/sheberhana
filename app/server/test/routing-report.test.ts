import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, engineProvider } from "@sheberhana/shared";
import type { Complexity, ModelSource, RoutingSettings, Task, TaskStatus } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, insertTask } from "../src/db/tasks.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { insertModel } from "../src/db/agents.ts";
import { setProjectRouting, setRouting } from "../src/db/routing.ts";
import { complexityUsage } from "../src/routing/report.ts";

const T0 = "2026-11-25 10:00";
const S0 = "2026-11-25 10:00:00";

function mkTask(pid: number, id: string, status: TaskStatus, complexity?: Complexity): Task {
  return {
    id, project_id: pid, title: "Заголовок", sprint: 9, area: "SERVER", priority: "P1", status,
    branch: `task/${id}`, scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
    ...(complexity ? { complexity } : {}),
  };
}

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  return { db, pid };
}

type Db = ReturnType<typeof openDb>;

function run(
  db: Db, pid: number, task: string, o: { role?: "worker" | "reviewer"; complexity?: Complexity; source?: ModelSource; input?: number; output?: number; cr?: number; cw?: number; cost?: number } = {},
): number {
  const r = insertRun(db, {
    project_id: pid, task_id: task, agent: "dev-1", role: o.role ?? "worker", engine: "claude", started: S0,
    ...(o.complexity ? { complexity: o.complexity } : {}),
    ...(o.source ? { model_source: o.source } : {}),
  });
  insertUsage(db, {
    run_id: r.id, status: "ok", turns: 1, input: o.input ?? 0, output: o.output ?? 0,
    cache_read: o.cr ?? 0, cache_write: o.cw ?? 0, cost_usd: o.cost ?? 0, model: "m",
  });
  return r.id;
}

const rule = (model: string) => ({ engine: "claude", model });
const rules = (hard: ReturnType<typeof rule> | null): RoutingSettings => ({ rules: { easy: null, normal: null, hard }, escalate_after: 2 });

test("пустая база: три нулевые строки по порядку, доли null", () => {
  const { db } = setup();
  const u = complexityUsage(db);
  assert.deepEqual(u.rows.map((r) => r.level), ["easy", "normal", "hard"]);
  for (const r of u.rows) {
    assert.deepEqual({ ...r, level: "x" }, { level: "x", tasks: 0, closed_tasks: 0, first_try_tasks: 0, first_try_share: null, escalated_tasks: 0, runs: 0, tokens: 0, cost_usd: 0 });
  }
  assert.equal(u.strong.actual_cost_usd, 0);
  db.close();
});

test("уровни, задача без уровня идёт в normal, old не считается, расход по запускам всех ролей", () => {
  const { db, pid } = setup();
  insertTask(db, mkTask(pid, "SPR-9-A-EASY", "new", "easy"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-NONE", "work"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-HARD", "done", "hard"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-OLD", "old", "hard"), "");
  run(db, pid, "SPR-9-A-NONE", { input: 100, output: 50, cr: 10, cw: 5, cost: 0.5 });
  run(db, pid, "SPR-9-A-NONE", { role: "reviewer", input: 1, cost: 0.25 });
  run(db, pid, "SPR-9-A-OLD", { input: 999, cost: 9 });
  const [easy, normal, hard] = complexityUsage(db).rows;
  assert.equal(easy!.tasks, 1);
  assert.equal(normal!.tasks, 1);
  assert.equal(hard!.tasks, 1);
  assert.equal(hard!.closed_tasks, 1);
  assert.equal(normal!.runs, 2);
  assert.equal(normal!.tokens, 166);
  assert.equal(normal!.cost_usd, 0.75);
  assert.equal(hard!.runs, 0);
  db.close();
});

test("с первого раза / после возврата / после «не закрыл»", () => {
  const { db, pid } = setup();
  for (const id of ["SPR-9-A-OK", "SPR-9-A-REJ", "SPR-9-A-HOLD", "SPR-9-A-TWO", "SPR-9-A-BOUNCE"]) insertTask(db, mkTask(pid, id, "done"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-OPEN", "work"), "");
  run(db, pid, "SPR-9-A-OK");
  run(db, pid, "SPR-9-A-REJ");
  addEvent(db, pid, "SPR-9-A-REJ", T0, "rev-1", "ВОЗВРАЩЕНА С ПРОВЕРКИ: x", "reject");
  run(db, pid, "SPR-9-A-HOLD");
  addEvent(db, pid, "SPR-9-A-HOLD", T0, "system", "исполнитель завершился, не закрыв задачу", "hold_auto");
  run(db, pid, "SPR-9-A-TWO");
  run(db, pid, "SPR-9-A-TWO");
  run(db, pid, "SPR-9-A-BOUNCE");
  addEvent(db, pid, "SPR-9-A-BOUNCE", T0, "system", "слияние не прошло", "bounced");
  run(db, pid, "SPR-9-A-OPEN");
  const n = complexityUsage(db).rows[1]!;
  assert.equal(n.tasks, 6);
  assert.equal(n.closed_tasks, 5);
  assert.equal(n.first_try_tasks, 1);
  assert.equal(n.first_try_share, 0.2);
  db.close();
});

test("hold_auto с другим текстом не считается неудачей", () => {
  const { db, pid } = setup();
  insertTask(db, mkTask(pid, "SPR-9-A-A", "done"), "");
  run(db, pid, "SPR-9-A-A");
  addEvent(db, pid, "SPR-9-A-A", T0, "system", "бюджет исчерпан", "hold_auto");
  assert.equal(complexityUsage(db).rows[1]!.first_try_tasks, 1);
  db.close();
});

test("повышенная задача: запуск по правилу с другим уровнем", () => {
  const { db, pid } = setup();
  insertTask(db, mkTask(pid, "SPR-9-A-UP", "work", "easy"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-SAME", "work", "easy"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-MAN", "work", "easy"), "");
  run(db, pid, "SPR-9-A-UP", { complexity: "easy", source: "global_rule" });
  run(db, pid, "SPR-9-A-UP", { complexity: "normal", source: "global_rule" });
  run(db, pid, "SPR-9-A-SAME", { complexity: "easy", source: "global_rule" });
  run(db, pid, "SPR-9-A-MAN", { complexity: "hard", source: "agent" });
  const easy = complexityUsage(db).rows[0]!;
  assert.equal(easy.escalated_tasks, 1);
  assert.equal(easy.runs, 4);
  db.close();
});

test("фильтр проекта", () => {
  const { db, pid } = setup();
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  insertTask(db, mkTask(pid, "SPR-9-A-ONE", "done"), "");
  insertTask(db, mkTask(pid2, "SPR-9-A-ONE", "done"), "");
  insertTask(db, mkTask(pid2, "SPR-9-A-TWOB", "work"), "");
  run(db, pid, "SPR-9-A-ONE", { input: 10, cost: 1 });
  run(db, pid2, "SPR-9-A-ONE", { input: 20, cost: 2 });
  assert.equal(complexityUsage(db).rows[1]!.tasks, 3);
  assert.equal(complexityUsage(db).rows[1]!.tokens, 30);
  const a = complexityUsage(db, pid);
  assert.equal(a.rows[1]!.tasks, 1);
  assert.equal(a.rows[1]!.tokens, 10);
  assert.equal(a.rows[1]!.runs, 1);
  assert.equal(a.strong.actual_cost_usd, 1);
  assert.equal(complexityUsage(db, pid2).rows[1]!.tasks, 2);
  db.close();
});

test("strong: нет правила, нет цен, цены есть, правило проекта", () => {
  const { db, pid } = setup();
  insertTask(db, mkTask(pid, "SPR-9-A-ONE", "done", "easy"), "");
  run(db, pid, "SPR-9-A-ONE", { input: 1_000_000, output: 500_000, cr: 2_000_000, cw: 100_000, cost: 3 });

  setRouting(db, rules(null));
  let s = complexityUsage(db).strong;
  assert.deepEqual(s, { engine: null, model: null, actual_cost_usd: 3, cost_usd: null, note: "для сложных задач правила нет — сравнивать не с чем" });

  setRouting(db, rules(rule("big")));
  s = complexityUsage(db).strong;
  assert.equal(s.cost_usd, null, "модели нет в каталоге");
  assert.equal(s.note, "нет цен в каталоге для big");
  assert.equal(s.model, "big");

  const provider = engineProvider("claude");
  insertModel(db, { provider, model_id: "big", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  s = complexityUsage(db).strong;
  assert.equal(s.cost_usd, null, "все цены 0");
  assert.match(s.note, /нет цен в каталоге/);

  db.prepare("UPDATE models SET price_input = 15, price_output = 75, price_cache_read = 1.5, price_cache_write = 18.75 WHERE model_id = 'big'").run();
  s = complexityUsage(db).strong;
  // 1*15 + 0.5*75 + 2*1.5 + 0.1*18.75 = 15 + 37.5 + 3 + 1.875
  assert.ok(Math.abs(s.cost_usd! - 57.375) < 1e-9);
  assert.equal(s.actual_cost_usd, 3);
  assert.equal(s.note, "оценка: те же токены по ценам big; другая модель потратила бы иначе");

  setProjectRouting(db, pid, { rules: { easy: null, normal: null, hard: rule("proj") }, escalate_after: null });
  assert.equal(complexityUsage(db, pid).strong.note, "нет цен в каталоге для proj");
  assert.equal(complexityUsage(db).strong.model, "big", "без проекта — общее правило");
  db.close();
});

test("возврат владельцем (owner_return) — неудача: задача не «с первого раза»", () => {
  const { db, pid } = setup();
  insertTask(db, mkTask(pid, "SPR-9-A-OK", "done"), "");
  insertTask(db, mkTask(pid, "SPR-9-A-OWN", "done"), "");
  run(db, pid, "SPR-9-A-OK");
  run(db, pid, "SPR-9-A-OWN");
  addEvent(db, pid, "SPR-9-A-OWN", T0, "owner", "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: поправь", "owner_return");
  const n = complexityUsage(db).rows[1]!;
  assert.equal(n.closed_tasks, 2);
  assert.equal(n.first_try_tasks, 1);
  db.close();
});
