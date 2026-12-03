import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LAUNCH_CONCURRENCY,
  LAUNCH_CONCURRENCY_MAX,
  LaunchOriginSchema,
  LaunchProgressSchema,
  LaunchSchema,
  LaunchSettingsSchema,
  LaunchStateSchema,
  LaunchStatusSchema,
  LaunchTaskRefSchema,
  LaunchTaskSchema,
  StartLaunchSchema,
} from "../src/index.ts";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, true, JSON.stringify(v));
const bad = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  assert.equal(s.safeParse(v).success, false, JSON.stringify(v));

const ref = { project_id: 1, task_id: "SPR-1-SERVER-ADD_X" };
const task = {
  project_id: 1,
  project_name: "sheberhana",
  task_id: "SPR-1-SERVER-ADD_X",
  title: "Задача",
  status: "work",
  merged: false,
  origin: "picked",
};
const progress = { picked: 1, dependent: 0, work: 1, done: 0, returned: 0, held: 0, waiting: 0, cost_usd: 0.5, tokens: 100 };
const runner = { project_id: 1, name: "dev-1", task_id: "SPR-1-SERVER-ADD_X", alive: true, idle: false };
const launch = {
  id: 1,
  status: "running",
  concurrency: 2,
  started: "2026-11-26 09:00:00",
  finished: null,
  reason: "",
  progress,
  tasks: [task],
  runners: [runner],
};

test("константы запуска", () => {
  assert.equal(DEFAULT_LAUNCH_CONCURRENCY, 2);
  assert.equal(LAUNCH_CONCURRENCY_MAX, 8);
});

test("LaunchSettingsSchema: 1…8", () => {
  ok(LaunchSettingsSchema, { concurrency: 1 });
  ok(LaunchSettingsSchema, { concurrency: 8 });
  bad(LaunchSettingsSchema, { concurrency: 0 });
  bad(LaunchSettingsSchema, { concurrency: 9 });
  bad(LaunchSettingsSchema, { concurrency: 1.5 });
  bad(LaunchSettingsSchema, {});
});

test("LaunchTaskRefSchema", () => {
  ok(LaunchTaskRefSchema, ref);
  bad(LaunchTaskRefSchema, { ...ref, task_id: "bad" });
  bad(LaunchTaskRefSchema, { ...ref, project_id: "1" });
});

test("StartLaunchSchema: список 1…200 без повторов, concurrency 1…8", () => {
  ok(StartLaunchSchema, { tasks: [ref] });
  ok(StartLaunchSchema, { tasks: [ref, { ...ref, project_id: 2 }], concurrency: 3 });
  ok(StartLaunchSchema, { tasks: [ref, { ...ref, task_id: "SPR-1-SERVER-ADD_Y" }] });
  bad(StartLaunchSchema, { tasks: [] });
  bad(StartLaunchSchema, { tasks: [ref, { ...ref }] });
  bad(StartLaunchSchema, { tasks: [ref], concurrency: 0 });
  bad(StartLaunchSchema, { tasks: [ref], concurrency: 9 });
  const many = Array.from({ length: 201 }, (_, i) => ({ project_id: i, task_id: ref.task_id }));
  ok(StartLaunchSchema, { tasks: many.slice(0, 200) });
  bad(StartLaunchSchema, { tasks: many });
});

test("статусы и происхождение", () => {
  for (const s of ["running", "finished", "stopped"]) ok(LaunchStatusSchema, s);
  bad(LaunchStatusSchema, "paused");
  for (const s of ["picked", "dependent"]) ok(LaunchOriginSchema, s);
  bad(LaunchOriginSchema, "manual");
});

test("LaunchTaskSchema и LaunchProgressSchema", () => {
  ok(LaunchTaskSchema, task);
  ok(LaunchTaskSchema, { ...task, status: "done", merged: true, origin: "dependent" });
  bad(LaunchTaskSchema, { ...task, status: "closed" });
  bad(LaunchTaskSchema, { ...task, merged: "no" });
  ok(LaunchProgressSchema, progress);
  bad(LaunchProgressSchema, { ...progress, work: -1 });
  bad(LaunchProgressSchema, { ...progress, cost_usd: -0.1 });
  bad(LaunchProgressSchema, { ...progress, tokens: 1.5 });
});

test("LaunchSchema и LaunchStateSchema", () => {
  ok(LaunchSchema, launch);
  ok(LaunchSchema, { ...launch, status: "stopped", finished: "2026-11-26 18:00:00", reason: "остановил владелец" });
  bad(LaunchSchema, { ...launch, started: "2026-11-26 09:00" });
  bad(LaunchSchema, { ...launch, concurrency: 9 });
  bad(LaunchSchema, { ...launch, runners: [{ name: "x" }] });
  ok(LaunchStateSchema, { launch });
  ok(LaunchStateSchema, { launch: null });
  bad(LaunchStateSchema, {});
});
