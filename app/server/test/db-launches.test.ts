import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, DEFAULT_LAUNCH_CONCURRENCY } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import {
  addLaunchTask,
  currentLaunch,
  finishLaunch,
  getLaunch,
  getLaunchSettings,
  insertLaunch,
  lastLaunch,
  listLaunchTasks,
  setLaunchSettings,
} from "../src/db/launches.ts";

const T0 = "2026-11-26 10:00";
const S0 = "2026-11-26 10:00:00";
const S1 = "2026-11-26 10:05:00";
const S2 = "2026-11-26 10:10:00";

function setup(): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), T0).id;
  return { db, pid, pid2 };
}

function count(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
}

const launchMigration = MIGRATIONS.findIndex((m) => m.name === "launches");

function assertHas(actual: unknown[],expected: string[]): void {
  for (const e of expected) assert.ok(actual.includes(e), `нет «${e}» среди ${actual.join(", ")}`);
}

test("миграция launches: последняя по номеру, таблицы и индексы с нуля", () => {
  assert.ok(launchMigration >= 9);
  assert.equal(MIGRATIONS[launchMigration]!.version, launchMigration + 1);
  assert.equal(MIGRATIONS[MIGRATIONS.length - 1]!.version, MIGRATIONS.length);
  const db = openDb(":memory:");
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'launch%' ORDER BY name")
    .all()
    .map((r) => r.name);
  assertHas(tables, ["launch_tasks", "launches"]);
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'launch%' AND sql IS NOT NULL ORDER BY name")
    .all()
    .map((r) => r.name);
  assertHas(idx, ["launch_tasks_project", "launches_one_running"]);
  db.close();
});

for (const from of [9, launchMigration]) {
  test(`база версии ${from} мигрирует до ${MIGRATIONS.length} без потерь`, () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db, MIGRATIONS.slice(0, from));
    db.prepare("INSERT INTO projects (name, path, created) VALUES ('old', '/old', ?)").run(T0);
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('x', 'y', ?)").run(S0);
    assert.deepEqual(migrate(db), { from, to: MIGRATIONS.length });
    assert.equal(getSetting(db, "x"), "y");
    assert.equal(currentLaunch(db), undefined);
    const l = insertLaunch(db, { concurrency: 2, started: S0, tasks: [{ project_id: 1, task_id: "SPR-1-A-X" }] });
    assert.equal(listLaunchTasks(db, l.id).length, 1);
    db.close();
  });
}

test("insertLaunch: running с отмеченными задачами; get / current / last", () => {
  const { db, pid, pid2 } = setup();
  assert.equal(lastLaunch(db), undefined);
  const l = insertLaunch(db, {
    concurrency: 3,
    started: S0,
    tasks: [
      { project_id: pid, task_id: "SPR-1-A-X" },
      { project_id: pid2, task_id: "SPR-1-A-X" },
    ],
  });
  assert.deepEqual(l, { id: l.id, status: "running", concurrency: 3, started: S0, finished: null, reason: "" });
  assert.deepEqual(getLaunch(db, l.id), l);
  assert.equal(getLaunch(db, 999), undefined);
  assert.deepEqual(currentLaunch(db), l);
  assert.deepEqual(lastLaunch(db), l);
  assert.deepEqual(listLaunchTasks(db, l.id), [
    { launch_id: l.id, project_id: pid, task_id: "SPR-1-A-X", origin: "picked", added: S0 },
    { launch_id: l.id, project_id: pid2, task_id: "SPR-1-A-X", origin: "picked", added: S0 },
  ]);
  db.close();
});

test("второй running не вставляется, после окончания — можно", () => {
  const { db, pid } = setup();
  const a = insertLaunch(db, { concurrency: 2, started: S0, tasks: [{ project_id: pid, task_id: "SPR-1-A-X" }] });
  assert.throws(
    () => insertLaunch(db, { concurrency: 2, started: S1, tasks: [{ project_id: pid, task_id: "SPR-1-A-Y" }] }),
    /UNIQUE/,
  );
  assert.throws(() => db.prepare("INSERT INTO launches (status, concurrency, started) VALUES ('running', 1, ?)").run(S1), /UNIQUE/);
  assert.equal(count(db, "launches"), 1);
  assert.equal(count(db, "launch_tasks"), 1);

  finishLaunch(db, a.id, "stopped", S1, "остановил владелец");
  const b = insertLaunch(db, { concurrency: 2, started: S2, tasks: [{ project_id: pid, task_id: "SPR-1-A-Y" }] });
  assert.equal(currentLaunch(db)!.id, b.id);
  assert.equal(lastLaunch(db)!.id, b.id);
  assert.throws(() => db.prepare("UPDATE launches SET status = 'running' WHERE id = ?").run(a.id), /UNIQUE/);
  assert.throws(() => db.prepare("UPDATE launches SET status = 'paused' WHERE id = ?").run(a.id), /CHECK/);
  db.close();
});

test("insertLaunch одной транзакцией: сбой на задаче — нет и запуска", () => {
  const { db } = setup();
  assert.throws(
    () => insertLaunch(db, { concurrency: 2, started: S0, tasks: [{ project_id: 999, task_id: "SPR-1-A-X" }] }),
    /FOREIGN KEY/,
  );
  assert.equal(count(db, "launches"), 0);
  assert.equal(count(db, "launch_tasks"), 0);
  db.close();
});

test("addLaunchTask: повтор без ошибки и без изменений", () => {
  const { db, pid } = setup();
  const l = insertLaunch(db, { concurrency: 2, started: S0, tasks: [{ project_id: pid, task_id: "SPR-1-A-X" }] });
  assert.equal(addLaunchTask(db, l.id, { project_id: pid, task_id: "SPR-1-A-Y" }, "dependent", S1), true);
  assert.equal(addLaunchTask(db, l.id, { project_id: pid, task_id: "SPR-1-A-Y" }, "picked", S2), false);
  assert.equal(addLaunchTask(db, l.id, { project_id: pid, task_id: "SPR-1-A-X" }, "dependent", S2), false);
  assert.deepEqual(
    listLaunchTasks(db, l.id).map((t) => [t.task_id, t.origin, t.added]),
    [
      ["SPR-1-A-X", "picked", S0],
      ["SPR-1-A-Y", "dependent", S1],
    ],
  );
  assert.throws(
    () => db.prepare("UPDATE launch_tasks SET origin = 'other' WHERE launch_id = ?").run(l.id),
    /CHECK/,
  );
  assert.deepEqual(listLaunchTasks(db, 999), []);
  db.close();
});

test("finishLaunch меняет только running", () => {
  const { db, pid } = setup();
  const l = insertLaunch(db, { concurrency: 2, started: S0, tasks: [{ project_id: pid, task_id: "SPR-1-A-X" }] });
  const done = finishLaunch(db, l.id, "finished", S1, "делать больше нечего");
  assert.deepEqual(done, { ...l, status: "finished", finished: S1, reason: "делать больше нечего" });
  assert.equal(currentLaunch(db), undefined);
  assert.deepEqual(lastLaunch(db), done);
  assert.equal(finishLaunch(db, l.id, "stopped", S2, "ещё раз"), undefined);
  assert.deepEqual(getLaunch(db, l.id), done);
  assert.equal(finishLaunch(db, 999, "stopped", S2, ""), undefined);
  db.close();
});

test("удаление проекта убирает его задачи из дня, удаление запуска — все задачи", () => {
  const { db, pid, pid2 } = setup();
  const l = insertLaunch(db, {
    concurrency: 2,
    started: S0,
    tasks: [
      { project_id: pid, task_id: "SPR-1-A-X" },
      { project_id: pid2, task_id: "SPR-1-A-Y" },
    ],
  });
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.deepEqual(listLaunchTasks(db, l.id).map((t) => [t.project_id, t.task_id]), [[pid2, "SPR-1-A-Y"]]);
  assert.deepEqual(getLaunch(db, l.id), l);
  db.prepare("DELETE FROM launches WHERE id = ?").run(l.id);
  assert.equal(count(db, "launch_tasks"), 0);
  db.close();
});

test("настройки запуска: умолчание, запись, битая запись, проверка границ", () => {
  const { db } = setup();
  assert.equal(DEFAULT_LAUNCH_CONCURRENCY, 2);
  assert.deepEqual(getLaunchSettings(db), { concurrency: 2 });
  assert.deepEqual(setLaunchSettings(db, { concurrency: 4 }), { concurrency: 4 });
  assert.deepEqual(getLaunchSettings(db), { concurrency: 4 });
  assert.deepEqual(JSON.parse(getSetting(db, "launch")!), { concurrency: 4 });

  assert.throws(() => setLaunchSettings(db, { concurrency: 0 }));
  assert.throws(() => setLaunchSettings(db, { concurrency: 9 }));
  assert.throws(() => setLaunchSettings(db, { concurrency: 1.5 }));
  assert.deepEqual(getLaunchSettings(db), { concurrency: 4 });

  setSetting(db, "launch", "{не json");
  assert.deepEqual(getLaunchSettings(db), { concurrency: 2 });
  setSetting(db, "launch", JSON.stringify({ concurrency: 50 }));
  assert.deepEqual(getLaunchSettings(db), { concurrency: 2 });
  db.close();
});
