import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AutopilotActionKindSchema, CreateProjectSchema } from "@sheberhana/shared";
import {
  autopilotProjects,
  claimAction,
  enabledProjects,
  getAutopilot,
  setAutopilot,
} from "../src/db/autopilot.ts";
import { appliedFileMigrations, FILE_MIGRATIONS, MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { addOwnerTodo } from "../src/db/owner-todos.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";

const MIGRATION_NAME = "20261216-spr-72-server-hold_exits";
const T0 = "2026-12-09 10:00";

function project(db: DatabaseSync, name: string): number {
  return insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/hold-exits-${name}`, check: "" }), T0).id;
}

test("миграция на старой базе: строка с judge_questions = 0 читается true, проект без строки — true, owner_todos работает", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  // база до нашей миграции: только файлы строго раньше MIGRATION_NAME
  const before = FILE_MIGRATIONS.filter((f) => f.name < MIGRATION_NAME);
  migrate(db, MIGRATIONS, before);
  assert.equal(appliedFileMigrations(db).includes(MIGRATION_NAME), false);

  const offPid = project(db, "judge-off");
  const noRowPid = project(db, "no-row");
  db.prepare(
    `INSERT INTO project_autopilot (project_id, enabled, plan_max, hourly_max, disabled_reason, judge_questions, updated)
     VALUES (?, 0, 6, 15, '', 0, '2026-12-09 09:00:00')`,
  ).run(offPid);

  migrate(db, MIGRATIONS, FILE_MIGRATIONS);
  assert.ok(appliedFileMigrations(db).includes(MIGRATION_NAME));

  const off = getAutopilot(db, offPid);
  assert.equal(off.judge_questions, true);
  assert.equal(off.enabled, false);
  assert.equal(off.plan_max, 6);
  assert.equal(off.hourly_max, 15);
  assert.equal(getAutopilot(db, noRowPid).judge_questions, true);

  // таблица owner_todos создана миграцией
  const todo = addOwnerTodo(db, { project_id: offPid, text: "дело", created: "2026-12-09 10:00:00" });
  assert.equal(todo.project_id, offPid);
  assert.equal(todo.done_at, null);
});

test("autopilotProjects: включён автопилот или судья вопросов, без строки — включён; архивные не участвуют", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const noRow = project(db, "no-row");
  const enabledOnly = project(db, "enabled-only");
  const judgeOnly = project(db, "judge-only");
  const bothOff = project(db, "both-off");
  const archived = project(db, "archived");
  const archivedEnabled = project(db, "archived-enabled");

  setAutopilot(db, enabledOnly, { enabled: true, judge_questions: false }, "2026-12-09 10:01:00");
  setAutopilot(db, judgeOnly, { enabled: false, judge_questions: true }, "2026-12-09 10:02:00");
  setAutopilot(db, bothOff, { enabled: false, judge_questions: false }, "2026-12-09 10:03:00");
  updateProject(db, archived, { archived: true });
  setAutopilot(db, archivedEnabled, { enabled: true }, "2026-12-09 10:04:00");
  updateProject(db, archivedEnabled, { archived: true });

  assert.deepEqual(autopilotProjects(db), [noRow, enabledOnly, judgeOnly]);
  // enabledProjects не меняется: только enabled = 1, архивные тоже
  assert.deepEqual(enabledProjects(db), [enabledOnly, archivedEnabled]);

  // выключение судьи при выключенном автопилоте убирает проект из прохода
  setAutopilot(db, judgeOnly, { judge_questions: false }, "2026-12-09 10:05:00");
  assert.equal(getAutopilot(db, judgeOnly).judge_questions, false);
  assert.deepEqual(autopilotProjects(db), [noRow, enabledOnly]);

  // включение автопилота возвращает проект даже с выключенным судьёй
  setAutopilot(db, bothOff, { enabled: true }, "2026-12-09 10:06:00");
  assert.deepEqual(autopilotProjects(db), [noRow, enabledOnly, bothOff]);
});

test("setAutopilot({ judge_questions: false }) сохраняется при правке других полей и выключении сервисом", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = project(db, "persist");
  setAutopilot(db, pid, { judge_questions: false }, "2026-12-09 10:01:00");
  assert.equal(setAutopilot(db, pid, { plan_max: 4 }, "2026-12-09 10:02:00").judge_questions, false);
  assert.equal(getAutopilot(db, pid).judge_questions, false);
  assert.deepEqual(autopilotProjects(db), []);
});

test("новые виды действий пауз пишутся в журнал без CHECK", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = project(db, "kinds");
  const kinds = ["judge_permission", "retry_env", "repair_env", "rewrite_card", "recheck_sandbox", "close_owner_todo"] as const;
  for (const action of kinds) {
    assert.ok(AutopilotActionKindSchema.options.includes(action));
    const a = claimAction(db, { project_id: pid, item_kind: "hold", action, item_key: `${action}:1`, created: "2026-12-09 10:00:00" });
    assert.ok(a, action);
    assert.equal(a.action, action);
  }
});
