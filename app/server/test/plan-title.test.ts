import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { CreateProjectSchema, PlanListItemSchema } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getPlan, insertPlan } from "../src/db/plans.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerPlans } from "../src/api/plans.ts";
import { PLAN_TITLE_MAX, planTitle, summaryWithoutTitle, titleFromText } from "../src/planning/title.ts";

const LONG =
  "Два оставшихся пункта шага 1 из docs/REPORT: сделать названия планов короткими и понятными для владельца. Остальное потом.";

test("titleFromText: первая фраза, обрезка по слову до 60 символов", () => {
  assert.equal(titleFromText("Добавить кнопку. Потом ещё что-то"), "Добавить кнопку");
  assert.equal(titleFromText("Сделать X.\nИ Y"), "Сделать X");
  const t = titleFromText(LONG);
  assert.ok(t.length <= PLAN_TITLE_MAX);
  assert.equal(t, "Два оставшихся пункта шага 1 из docs/REPORT: сделать");
  assert.ok(LONG.startsWith(t) && LONG[t.length] === " ");
  // одно длинное слово режется жёстко
  assert.equal(titleFromText("а".repeat(100)).length, 60);
  assert.equal(titleFromText("   "), "");
});

test("planTitle: строка title: из итога lead, иначе цель; итог без строки title", () => {
  const summary = "title: Короткие названия планов\n\nДобавил поле.\n";
  assert.equal(planTitle(summary, LONG, 1), "Короткие названия планов");
  assert.equal(summaryWithoutTitle(summary), "Добавил поле.\n");
  assert.equal(planTitle("Добавил поле.\n", "Сделать X. Затем Y", 1), "Сделать X");
  assert.equal(planTitle("title: " + "слово ".repeat(30), "Цель", 1).length <= 60, true);
  assert.equal(planTitle("", "...", 7), "...");
  assert.equal(summaryWithoutTitle("без названия"), "без названия");
});

test("миграция 26: у старых планов непустое название ≤ 60, то же правило, что в коде", () => {
  const db = new DatabaseSync(":memory:");
  const v = MIGRATIONS.findIndex((m) => m.name === "plan_title") + 1;
  assert.ok(v > 0);
  migrate(db, MIGRATIONS.slice(0, v - 1));
  db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', '2026-11-25 10:00')").run();
  const goals = [LONG, "Сделать X.\nИ Y", "Добавить кнопку! Потом ещё", "а".repeat(100), "...", "Коротко", "  много   пробелов  тут  "];
  for (const g of goals) {
    db.prepare(
      `INSERT INTO plans (project_id, goal, kind, status, engine, max_turns, created, updated)
       VALUES (1, ?, 'tasks', 'ready', 'claude', 100, '2026-11-25 10:00:00', '2026-11-25 10:00:00')`,
    ).run(g);
  }
  assert.deepEqual(migrate(db), { from: v - 1, to: MIGRATIONS.length });
  const rows = db.prepare("SELECT goal, title FROM plans ORDER BY id").all() as { goal: string; title: string }[];
  for (const r of rows) {
    assert.ok(r.title.length > 0 && r.title.length <= 60, `«${r.title}»`);
  }
  // SQL и TypeScript дают одно и то же там, где фраза не пустая
  for (const r of rows) {
    const ts = titleFromText(r.goal);
    if (ts !== "") assert.equal(r.title, ts, r.goal);
  }
  assert.equal(rows[0]!.title, "Два оставшихся пункта шага 1 из docs/REPORT: сделать");
  assert.equal(rows[4]!.title, "...");
  // повторный вызов — ничего не меняет
  assert.deepEqual(migrate(db), { from: MIGRATIONS.length, to: MIGRATIONS.length });
});

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-11-25 10:00");
  const bus = new EventBus();
  const events: string[] = [];
  bus.on((e) => events.push(e.type));
  const board = createBoard({ db, bus });
  const app = Fastify();
  registerErrorHandler(app);
  registerPlans(app, { db, board, bus });
  return { db, app, pid: p.id, events };
}

test("PATCH плана: переименование, название в списке и карточке; плохие входы — 400, чужой план — 404", async () => {
  const s = setup();
  const plan = insertPlan(s.db, { project_id: s.pid, goal: LONG, engine: "fake", max_turns: 100, created: "2026-11-25 10:00:00" });
  assert.equal(plan.title, "Два оставшихся пункта шага 1 из docs/REPORT: сделать");

  const url = `/api/projects/${s.pid}/plans/${plan.id}`;
  const res = await s.app.inject({ method: "PATCH", url, payload: { title: "  Новое имя  " } });
  assert.equal(res.statusCode, 200);
  assert.equal(PlanListItemSchema.parse(res.json()).title, "Новое имя");
  assert.equal(getPlan(s.db, plan.id)!.title, "Новое имя");
  assert.ok(s.events.includes("plan.changed"));
  // повтор того же запроса
  assert.equal((await s.app.inject({ method: "PATCH", url, payload: { title: "Новое имя" } })).statusCode, 200);

  const list = await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/plans` });
  assert.equal(PlanListItemSchema.array().parse(list.json())[0]!.title, "Новое имя");
  const card = await s.app.inject({ method: "GET", url });
  assert.equal(card.json().title, "Новое имя");

  for (const payload of [{ title: "" }, { title: "   " }, { title: "я".repeat(61) }, {}]) {
    const bad = await s.app.inject({ method: "PATCH", url, payload });
    assert.equal(bad.statusCode, 400, JSON.stringify(payload));
  }
  assert.equal((await s.app.inject({ method: "PATCH", url: `/api/projects/${s.pid}/plans/999`, payload: { title: "x" } })).statusCode, 404);
  assert.equal(getPlan(s.db, plan.id)!.title, "Новое имя");
});
