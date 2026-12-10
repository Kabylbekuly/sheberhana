import { test } from "node:test";
import assert from "node:assert/strict";
import { RunnerSchema, ServerEventSchema } from "../src/events.ts";

const base = { project_id: 1, name: "auto-1", task_id: null, alive: true, idle: true };

test("старый Runner и runner.state без полей паузы принимаются", () => {
  const r = RunnerSchema.parse(base);
  assert.equal(r.memory_paused_since, undefined);
  assert.equal(r.memory_paused_ms, undefined);
  const e = ServerEventSchema.parse({ type: "runner.state", ...base });
  assert.equal(e.type, "runner.state");
});

test("активная пауза: начало есть, сумма завершённых отдельно", () => {
  const input = { ...base, since: "2026-12-10 10:00:00", memory_paused_since: "2026-12-10 10:05:07", memory_paused_ms: 1500 };
  const r = RunnerSchema.parse(input);
  assert.equal(r.memory_paused_since, "2026-12-10 10:05:07");
  assert.equal(r.memory_paused_ms, 1500);
  assert.equal(r.since, "2026-12-10 10:00:00");
  const e = ServerEventSchema.parse({ type: "runner.state", ...input });
  assert.ok(e.type === "runner.state");
  assert.equal(e.memory_paused_since, "2026-12-10 10:05:07");
  assert.equal(e.memory_paused_ms, 1500);
});

test("завершённая пауза: начала нет, сумма увеличена; ноль допустим", () => {
  const r = RunnerSchema.parse({ ...base, memory_paused_ms: 61000 });
  assert.equal(r.memory_paused_since, undefined);
  assert.equal(r.memory_paused_ms, 61000);
  assert.equal(RunnerSchema.parse({ ...base, memory_paused_ms: 0 }).memory_paused_ms, 0);
  const e = ServerEventSchema.parse({ type: "runner.state", ...base, memory_paused_ms: 61000 });
  assert.ok(e.type === "runner.state");
  assert.equal(e.memory_paused_ms, 61000);
});

test("неверные даты начала паузы отклоняются", () => {
  for (const bad of ["2026-12-10T10:05:07Z", "2026-12-10", "10:05:07", "", "вчера"]) {
    assert.equal(RunnerSchema.safeParse({ ...base, memory_paused_since: bad }).success, false, bad);
    assert.equal(
      ServerEventSchema.safeParse({ type: "runner.state", ...base, memory_paused_since: bad }).success,
      false,
      bad,
    );
  }
});

test("отрицательное, дробное и нечисловое время пауз отклоняется", () => {
  for (const bad of [-1, 0.5, 1500.25, Number.NaN, "100", null]) {
    assert.equal(RunnerSchema.safeParse({ ...base, memory_paused_ms: bad }).success, false, String(bad));
    assert.equal(
      ServerEventSchema.safeParse({ type: "runner.state", ...base, memory_paused_ms: bad }).success,
      false,
      String(bad),
    );
  }
});
