import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { UpdateAutopilotSettings } from "@sheberhana/shared";
import {
  ACTION_UNFINISHED_ERROR,
  claimAction,
  countActionsSince,
  disableAutopilot,
  enabledProjects,
  finishAction,
  getAction,
  getAutopilot,
  listActions,
  markUndone,
  setAutopilot,
} from "../src/db/autopilot.ts";
import { appliedFileMigrations, openDb } from "../src/db/index.ts";
import { sql as migrationSql } from "../src/db/migrations/20261202-spr-57-server-autopilot_store.ts";
import { sql as judgeMigrationSql } from "../src/db/migrations/20261215-spr-71-server-judge_store.ts";
import { insertProject } from "../src/db/projects.ts";

const T0 = "2026-12-02 10:00";
/** Ошибка схемы zod по нужному полю (не любая ошибка). */
const schemaError = (field: string) => (e: unknown) =>
  e instanceof Error && e.name === "ZodError" && (e as Error & { issues: { path: unknown[] }[] }).issues.some((i) => i.path[0] === field);
const OFF = { enabled: false, plan_max: 8, hourly_max: 20, disabled_reason: "", judge_questions: true };

function project(db: ReturnType<typeof openDb>, name: string): number {
  return insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "" }), T0).id;
}

function setup() {
  const db = openDb(":memory:");
  const pid = project(db, "demo");
  return { db, pid };
}

test("миграция: применена, у sheberhana автопилот включён, у прочих и новых проектов — выключен", () => {
  const db = openDb(":memory:");
  assert.ok(appliedFileMigrations(db).includes("20261202-spr-57-server-autopilot_store"));
  const sheberhana = project(db, "sheberhana");
  const other = project(db, "other");
  // повторяем миграцию на базе, где проекты уже есть: так она пройдёт у владельца
  db.exec("DROP TABLE autopilot_actions; DROP TABLE project_autopilot;");
  db.exec(migrationSql);
  db.exec(judgeMigrationSql);
  const q = getAutopilot(db, sheberhana);
  assert.equal(q.enabled, true);
  assert.equal(q.plan_max, 8);
  assert.equal(q.hourly_max, 20);
  assert.equal(q.disabled_reason, "");
  assert.deepEqual(getAutopilot(db, other), OFF);
  const fresh = project(db, "fresh");
  assert.deepEqual(getAutopilot(db, fresh), OFF, "новый проект после миграции — выключен");
  assert.deepEqual(enabledProjects(db), [sheberhana]);
  const updated = db.prepare("SELECT updated FROM project_autopilot WHERE project_id = ?").get(sheberhana) as { updated: string };
  assert.match(updated.updated, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("миграция на пустой базе (нет проекта sheberhana): строк настройки нет", () => {
  const db = openDb(":memory:");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM project_autopilot").get() as { n: number }).n, 0);
  assert.deepEqual(enabledProjects(db), []);
});

test("удаление проекта удаляет настройку и журнал (ON DELETE CASCADE)", () => {
  const { db, pid } = setup();
  setAutopilot(db, pid, { enabled: true });
  claimAction(db, { project_id: pid, item_kind: "plan_ready", action: "approve_plan", item_key: "plan:1" });
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM project_autopilot").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_actions").get() as { n: number }).n, 0);
});

test("setAutopilot: upsert, частичный патч, включение очищает причину выключения", () => {
  const { db, pid } = setup();
  assert.deepEqual(setAutopilot(db, pid, { plan_max: 3 }, "2026-12-02 10:00:00"), { ...OFF, plan_max: 3 });
  assert.deepEqual(setAutopilot(db, pid, { enabled: true, hourly_max: 7 }), {
    enabled: true,
    plan_max: 3,
    hourly_max: 7,
    disabled_reason: "",
    judge_questions: true,
  });
  assert.deepEqual(disableAutopilot(db, pid, "лимит действий за час"), {
    enabled: false,
    plan_max: 3,
    hourly_max: 7,
    disabled_reason: "лимит действий за час",
    judge_questions: true,
  });
  // правка без включения причину не трогает
  assert.equal(setAutopilot(db, pid, { plan_max: 4 }).disabled_reason, "лимит действий за час");
  // явное выключение владельцем тоже не стирает причину сервиса
  assert.equal(setAutopilot(db, pid, { enabled: false }).disabled_reason, "лимит действий за час");
  assert.deepEqual(setAutopilot(db, pid, { enabled: true }), {
    enabled: true,
    plan_max: 4,
    hourly_max: 7,
    disabled_reason: "",
    judge_questions: true,
  });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM project_autopilot WHERE project_id = ?").get(pid) as { n: number }).n, 1);
});

test("disableAutopilot без строки создаёт её выключенной с причиной и умолчаниями", () => {
  const { db, pid } = setup();
  assert.deepEqual(disableAutopilot(db, pid, "сбой"), { ...OFF, disabled_reason: "сбой" });
  assert.deepEqual(enabledProjects(db), []);
});

test("setAutopilot: неверный hourly_max и plan_max — ошибка схемы, база не меняется", () => {
  const { db, pid } = setup();
  for (const bad of [{ hourly_max: 0 }, { hourly_max: 101 }, { hourly_max: 2.5 }, { plan_max: 51 }, { plan_max: 0 }] as UpdateAutopilotSettings[]) {
    assert.throws(() => setAutopilot(db, pid, bad), schemaError(Object.keys(bad)[0]), JSON.stringify(bad));
  }
  assert.throws(
    () => setAutopilot(db, pid, { disabled_reason: "x" } as UpdateAutopilotSettings),
    (e: unknown) => e instanceof Error && e.name === "ZodError" && /disabled_reason/.test(e.message),
    "disabled_reason ставит только сервис",
  );
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM project_autopilot").get() as { n: number }).n, 0);
  assert.deepEqual(setAutopilot(db, pid, { hourly_max: 100, plan_max: 1 }), { ...OFF, hourly_max: 100, plan_max: 1 });
});

test("enabledProjects: только включённые, по возрастанию id", () => {
  const { db, pid } = setup();
  const b = project(db, "b");
  const c = project(db, "c");
  setAutopilot(db, c, { enabled: true });
  setAutopilot(db, b, { enabled: false });
  setAutopilot(db, pid, { enabled: true });
  assert.deepEqual(enabledProjects(db), [pid, c]);
});

test("claimAction: повтор item_key в проекте — null без исключения и без второй строки; в другом проекте — можно", () => {
  const { db, pid } = setup();
  const other = project(db, "other");
  const row = { project_id: pid, item_kind: "plan_ready", action: "approve_plan" as const, item_key: "plan_ready:5", plan_id: 5, created: "2026-12-02 10:00:01" };
  const a = claimAction(db, row);
  assert.ok(a);
  // до finishAction запись не выглядит выполненной: упади сервис здесь — в журнале «не завершено», а не «ok»
  assert.equal(a.status, "failed");
  assert.equal(a.error, ACTION_UNFINISHED_ERROR);
  assert.equal(a.plan_id, 5);
  assert.equal(a.task_id, null);
  assert.equal(a.question_id, null);
  assert.equal(a.undoable, false);
  assert.equal(claimAction(db, row), null);
  assert.equal(claimAction(db, { ...row, action: "merge", text: "другое" }), null, "ключ тот же — неважно, какое действие");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_actions").get() as { n: number }).n, 1);
  assert.ok(claimAction(db, { ...row, project_id: other }), "тот же ключ в другом проекте");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_actions").get() as { n: number }).n, 2);
});

test("finishAction: итог, undo и признак undoable; markUndone — один раз", () => {
  const { db, pid } = setup();
  const a = claimAction(db, { project_id: pid, item_kind: "unmerged", action: "merge", item_key: "unmerged:SPR-1-SERVER-X", task_id: "SPR-1-SERVER-X" })!;
  const ok = finishAction(db, a.id, "ok", "влил SPR-1-SERVER-X", { revert: "abc123" })!;
  assert.equal(ok.status, "ok");
  assert.equal(ok.error, "", "итог ok снимает ошибку «не завершено»");
  assert.equal(ok.text, "влил SPR-1-SERVER-X");
  assert.deepEqual(ok.undo, { revert: "abc123" });
  assert.equal(ok.undoable, true);
  assert.equal(ok.task_id, "SPR-1-SERVER-X");

  assert.equal(markUndone(db, a.id, "owner", "2026-12-02 11:00:00"), true);
  const undone = getAction(db, a.id)!;
  assert.equal(undone.undone_at, "2026-12-02 11:00:00");
  assert.equal(undone.undone_by, "owner");
  assert.equal(undone.undoable, false);
  assert.equal(markUndone(db, a.id, "other", "2026-12-02 12:00:00"), false, "повторная отмена");
  assert.equal(getAction(db, a.id)!.undone_by, "owner");
  assert.equal(markUndone(db, 9999, "owner"), false);

  const b = claimAction(db, { project_id: pid, item_kind: "check_failed", action: "retry_strong", item_key: "check_failed:2" })!;
  const failed = finishAction(db, b.id, "failed", "не перезапустил", { x: 1 }, "нет движка")!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "нет движка");
  assert.equal(failed.undoable, false, "неудачное действие не отменяется");

  const c = claimAction(db, { project_id: pid, item_kind: "kb_question", action: "answer_kb_question", item_key: "kb_question:3", question_id: 3 })!;
  const noUndo = finishAction(db, c.id, "ok", "ответил")!;
  assert.equal(noUndo.undo, null);
  assert.equal(noUndo.undoable, false);
  assert.equal(noUndo.question_id, 3);
  assert.equal(getAction(db, 12345), undefined);
});

test("countActionsSince: счёт за час по проекту, граница включительно", () => {
  const { db, pid } = setup();
  const other = project(db, "other");
  const times = ["2026-12-02 08:59:59", "2026-12-02 09:00:00", "2026-12-02 09:30:00", "2026-12-02 09:59:59"];
  times.forEach((created, i) => claimAction(db, { project_id: pid, item_kind: "hold", action: "retry_fallback", item_key: `k${i}`, created }));
  claimAction(db, { project_id: other, item_kind: "hold", action: "retry_fallback", item_key: "k0", created: "2026-12-02 09:10:00" });
  assert.equal(countActionsSince(db, pid, "2026-12-02 09:00:00"), 3);
  assert.equal(countActionsSince(db, other, "2026-12-02 09:00:00"), 1);
  assert.equal(countActionsSince(db, pid, "2026-12-02 10:00:00"), 0);
});

test("listActions: новые сверху, фильтр по проекту, лимит, пустой журнал", () => {
  const { db, pid } = setup();
  assert.deepEqual(listActions(db), []);
  const other = project(db, "other");
  claimAction(db, { project_id: pid, item_kind: "hold", action: "retry_fallback", item_key: "a", created: "2026-12-02 09:00:00" });
  claimAction(db, { project_id: other, item_kind: "hold", action: "retry_fallback", item_key: "b", created: "2026-12-02 09:05:00" });
  claimAction(db, { project_id: pid, item_kind: "hold", action: "switch_to_claude", item_key: "c", created: "2026-12-02 09:10:00" });
  assert.deepEqual(listActions(db).map((a) => a.item_key), ["c", "b", "a"]);
  assert.deepEqual(listActions(db, pid).map((a) => a.item_key), ["c", "a"]);
  assert.deepEqual(listActions(db, undefined, 1).map((a) => a.item_key), ["c"]);
});
