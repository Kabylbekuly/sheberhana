import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { AutopilotJudge } from "@sheberhana/shared";
import { claimAction, disableAutopilot, finishAction, getAction, getAutopilot, listActions, setAutopilot } from "../src/db/autopilot.ts";
import { appliedFileMigrations, FILE_MIGRATIONS, MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";

const MIGRATION_NAME = "20261215-spr-71-server-judge_store";
const T0 = "2026-12-07 15:00";

function project(db: DatabaseSync, name: string): number {
  return insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/judge-store-${name}`, check: "" }), T0).id;
}

test("миграция на старой базе: существующая строка project_autopilot получает judge_questions = true, проект без строки — тоже true", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  // база до нашей миграции: только файлы строго раньше MIGRATION_NAME
  const before = FILE_MIGRATIONS.filter((f) => f.name < MIGRATION_NAME);
  migrate(db, MIGRATIONS, before);
  assert.equal(appliedFileMigrations(db).includes(MIGRATION_NAME), false);

  const oldPid = project(db, "existing");
  const noRowPid = project(db, "no-row");
  db.prepare(
    `INSERT INTO project_autopilot (project_id, enabled, plan_max, hourly_max, disabled_reason, updated)
     VALUES (?, 0, 6, 15, '', '2026-12-07 14:00:00')`,
  ).run(oldPid);
  db.prepare(
    `INSERT INTO autopilot_actions (project_id, item_kind, action, item_key, text, status, error, created)
     VALUES (?, 'unmerged', 'merge', 'old:1', 'влито', 'ok', '', '2026-12-07 14:05:00')`,
  ).run(oldPid);

  migrate(db, MIGRATIONS, FILE_MIGRATIONS);
  assert.ok(appliedFileMigrations(db).includes(MIGRATION_NAME));

  const oldSettings = getAutopilot(db, oldPid);
  assert.equal(oldSettings.enabled, false);
  assert.equal(oldSettings.plan_max, 6);
  assert.equal(oldSettings.hourly_max, 15);
  assert.equal(oldSettings.judge_questions, true);

  const noRowSettings = getAutopilot(db, noRowPid);
  assert.equal(noRowSettings.enabled, false);
  assert.equal(noRowSettings.judge_questions, true);

  // старая запись журнала читается с judge: null
  const [oldAct] = listActions(db, oldPid);
  assert.ok(oldAct);
  assert.equal(oldAct.judge, null);

  // CHECK (judge_questions IN (0, 1)) держит допустимые значения в БД
  assert.throws(() => {
    db.prepare("UPDATE project_autopilot SET judge_questions = 2 WHERE project_id = ?").run(oldPid);
  });
});

test("setAutopilot и disableAutopilot: judge_questions сохраняется и не сбрасывается правкой других полей", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = project(db, "flags");

  // проект без строки — judge_questions: true
  assert.equal(getAutopilot(db, pid).judge_questions, true);

  // выключение судьи при выключенном автопилоте
  const off = setAutopilot(db, pid, { judge_questions: false }, "2026-12-07 15:01:00");
  assert.equal(off.enabled, false);
  assert.equal(off.judge_questions, false);
  assert.equal(getAutopilot(db, pid).judge_questions, false);

  // правка plan_max и enabled не сбрасывает judge_questions
  const afterPlan = setAutopilot(db, pid, { plan_max: 12 }, "2026-12-07 15:02:00");
  assert.equal(afterPlan.plan_max, 12);
  assert.equal(afterPlan.judge_questions, false);

  const afterEnable = setAutopilot(db, pid, { enabled: true }, "2026-12-07 15:03:00");
  assert.equal(afterEnable.enabled, true);
  assert.equal(afterEnable.judge_questions, false);

  // предохранитель автопилота не сбрасывает judge_questions
  const afterDisable = disableAutopilot(db, pid, "лимит", "2026-12-07 15:04:00");
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.judge_questions, false);

  // обратное включение
  const on = setAutopilot(db, pid, { judge_questions: true }, "2026-12-07 15:05:00");
  assert.equal(on.judge_questions, true);
  assert.equal(setAutopilot(db, pid, { hourly_max: 30 }, "2026-12-07 15:06:00").judge_questions, true);
});

test("finishAction: запись судьи сохраняется и читается через getAction/listActions; без неё и при битом JSON — null", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = project(db, "actions");

  const judge: AutopilotJudge = {
    question: "Какой формат ответа вернуть?",
    options: ["JSON", "текст"],
    answer: "JSON",
    option: 1,
    engine: "codex",
    model: "gpt-6",
    reason: "Соответствует остальным маршрутам API",
    confidence: 0.92,
  };

  const a1 = claimAction(db, {
    project_id: pid,
    item_kind: "question",
    action: "judge_answer",
    item_key: "question:SPR-71-SHARED-JUDGE_STORE:t1",
    task_id: "SPR-71-SHARED-JUDGE_STORE",
    created: "2026-12-07 15:00:00",
  })!;
  assert.equal(a1.judge, null);

  const done1 = finishAction(db, a1.id, "ok", "судья ответил: JSON", null, "", judge)!;
  assert.deepEqual(done1.judge, judge);
  assert.deepEqual(getAction(db, a1.id)!.judge, judge);

  const a2 = claimAction(db, {
    project_id: pid,
    item_kind: "unmerged",
    action: "merge",
    item_key: "unmerged:SPR-71-SHARED-JUDGE_STORE:t2",
    task_id: "SPR-71-SHARED-JUDGE_STORE",
    created: "2026-12-07 15:01:00",
  })!;
  const done2 = finishAction(db, a2.id, "ok", "влито")!;
  assert.equal(done2.judge, null);
  assert.equal(getAction(db, a2.id)!.judge, null);

  const listed = listActions(db, pid);
  assert.equal(listed.length, 2);
  assert.equal(listed[0]!.id, a2.id);
  assert.equal(listed[0]!.judge, null);
  assert.equal(listed[1]!.id, a1.id);
  assert.deepEqual(listed[1]!.judge, judge);

  // битый JSON и JSON не по схеме в колонке judge → null без падения
  db.prepare("UPDATE autopilot_actions SET judge = ? WHERE id = ?").run("{broken json", a1.id);
  assert.equal(getAction(db, a1.id)!.judge, null);
  db.prepare("UPDATE autopilot_actions SET judge = ? WHERE id = ?").run(JSON.stringify({ question: "x", confidence: 5 }), a1.id);
  assert.equal(getAction(db, a1.id)!.judge, null);

  // невалидный объект judge в finishAction отклоняется схемой
  assert.throws(() => finishAction(db, a2.id, "ok", "x", null, "", { ...judge, confidence: 1.5 }));
});
