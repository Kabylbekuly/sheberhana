import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RUN_SILENT_MINUTES,
  RUN_SILENT_MINUTES_MAX,
  RUN_SILENT_MINUTES_MIN,
  WatchSettingsSchema,
} from "../src/index.ts";

test("DEFAULT_RUN_SILENT_MINUTES и границы порога", () => {
  assert.equal(DEFAULT_RUN_SILENT_MINUTES, 15);
  assert.equal(RUN_SILENT_MINUTES_MIN, 1);
  assert.equal(RUN_SILENT_MINUTES_MAX, 1440);
});

test("WatchSettingsSchema: принимает целые 1..1440, отвергает всё вне диапазона и неверные типы", () => {
  assert.deepEqual(WatchSettingsSchema.parse({ run_silent_minutes: 1 }), { run_silent_minutes: 1 });
  assert.deepEqual(WatchSettingsSchema.parse({ run_silent_minutes: DEFAULT_RUN_SILENT_MINUTES }), {
    run_silent_minutes: 15,
  });
  assert.deepEqual(WatchSettingsSchema.parse({ run_silent_minutes: 1440 }), { run_silent_minutes: 1440 });

  for (const bad of [
    {},
    { run_silent_minutes: 0 },
    { run_silent_minutes: -5 },
    { run_silent_minutes: 1441 },
    { run_silent_minutes: 15.5 },
    { run_silent_minutes: "15" },
    { run_silent_minutes: null },
    { run_silent_minutes: Number.NaN },
  ]) {
    assert.equal(WatchSettingsSchema.safeParse(bad).success, false, `должно отвергнуть ${JSON.stringify(bad)}`);
  }
});
