import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreatePlanSchema, CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { listPlans, updatePlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createPlanner } from "../src/planning/planner.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

async function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-dedup-")));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-25 10:00");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const planner = createPlanner({
    db,
    board,
    bus,
    engines: { fake: createFakeAdapter({ delayMs: 5 }) },
    plansDir: path.join(root, "plans"),
    logsDir: path.join(root, "logs"),
  });
  t.after(async () => {
    await planner.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, pid: p.id, planner };
}

const goal = (g: string) => CreatePlanSchema.parse({ goal: g });

async function conflict(p: Promise<unknown>, re: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof BoardError, String(e));
    assert.equal(e.code, "conflict");
    assert.match(e.message, re);
    return true;
  });
}

test("дубль цели: running блокируется с номером плана, новый план не создаётся", async (t) => {
  const s = await setup(t);
  const first = await s.planner.start(s.pid, goal("Сделать Два файла"));
  assert.equal(first.status, "running");
  await conflict(s.planner.start(s.pid, goal("  сделать два ФАЙЛА ")), new RegExp(`план №${first.id} \\(running\\)`));
  assert.equal(listPlans(s.db, s.pid).length, 1);
});

for (const status of ["ready", "approved"] as const) {
  test(`дубль цели: ${status} блокируется`, async (t) => {
    const s = await setup(t);
    const first = await s.planner.start(s.pid, goal("Общая цель"));
    await s.planner.idle();
    updatePlan(s.db, first.id, { status, updated: "2026-12-11 13:00:00" });
    await conflict(s.planner.start(s.pid, goal("Общая цель")), new RegExp(`план №${first.id} \\(${status}\\)`));
    assert.equal(listPlans(s.db, s.pid).length, 1);
  });
}

for (const status of ["failed", "discarded", "stopped"] as const) {
  test(`дубль цели: ${status} не блокирует новый запуск`, async (t) => {
    const s = await setup(t);
    const first = await s.planner.start(s.pid, goal("Общая цель"));
    await s.planner.idle();
    updatePlan(s.db, first.id, { status, updated: "2026-12-11 13:00:00" });
    const second = await s.planner.start(s.pid, goal("Общая цель"));
    assert.notEqual(second.id, first.id);
    assert.equal(listPlans(s.db, s.pid).length, 2);
  });
}

test("другая цель не блокируется", async (t) => {
  const s = await setup(t);
  const first = await s.planner.start(s.pid, goal("Цель один"));
  await s.planner.idle();
  updatePlan(s.db, first.id, { status: "ready", updated: "2026-12-11 13:00:00" });
  const second = await s.planner.start(s.pid, goal("Цель два"));
  assert.notEqual(second.id, first.id);
});
