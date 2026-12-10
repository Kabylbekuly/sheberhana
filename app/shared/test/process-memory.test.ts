import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProcessConsumerSchema,
  ProcessMemorySnapshotSchema,
  PROCESS_MEMORY_PERIOD_MS,
  PROCESS_MEMORY_STALE_MS,
  effectiveSnapshotState,
  sumProcessMemory,
  unavailableProcessMemory,
} from "../src/index.ts";
import type { ProcessConsumer } from "../src/index.ts";

const row = (o: Partial<ProcessConsumer> = {}): ProcessConsumer => ({
  kind: "runner", key: "r:1", name: "auto-1", pid: 10, bytes: 100, metric: "rss", sampled_at: "2026-12-10 10:00:00", partial: false, ...o,
});

test("схема потребителя: nullable bytes и отказ на плохих размерах", () => {
  assert.equal(ProcessConsumerSchema.safeParse(row({ bytes: null })).success, true);
  assert.equal(ProcessConsumerSchema.safeParse(row({ bytes: 0 })).success, true);
  for (const bytes of [-1, 1.5, Number.NaN, Infinity, "5"]) {
    assert.equal(ProcessConsumerSchema.safeParse(row({ bytes: bytes as never })).success, false, String(bytes));
  }
  assert.equal(ProcessConsumerSchema.safeParse(row({ pid: 0 })).success, false);
  assert.equal(ProcessConsumerSchema.safeParse(row({ kind: "x" as never })).success, false);
});

test("одинаковые имена разных проектов различаются ключом", () => {
  const a = row({ key: "p1:r", project_id: 1, name: "auto-1" });
  const b = row({ key: "p2:r", project_id: 2, name: "auto-1", pid: 11 });
  assert.notEqual(a.key, b.key);
  assert.equal(ProcessConsumerSchema.safeParse(a).success && ProcessConsumerSchema.safeParse(b).success, true);
});

test("начальный снимок валиден и unavailable, null не ноль", () => {
  const s = unavailableProcessMemory();
  assert.equal(ProcessMemorySnapshotSchema.safeParse(s).success, true);
  assert.equal(s.state, "unavailable");
  assert.equal(s.totals.runners, null);
});

test("суммы: проверки вне агента, null пропускается, 0 отличается от null", () => {
  const t = sumProcessMemory([
    row({ bytes: 100 }), row({ key: "r:2", bytes: 50 }), row({ key: "r:3", bytes: null }),
    row({ kind: "check", key: "c", bytes: 1000 }), row({ kind: "external", key: "e", bytes: 0 }),
  ]);
  assert.deepEqual(t, { runners: 150, checks: 1000, external: 0 });
  assert.equal(sumProcessMemory([row({ bytes: null })]).runners, null);
  assert.equal(sumProcessMemory([]).checks, null);
});

test("периоды и stale по возрасту", () => {
  assert.equal(PROCESS_MEMORY_PERIOD_MS, 10_000);
  assert.equal(PROCESS_MEMORY_STALE_MS, 30_000);
  const t0 = Date.parse("2026-12-10T10:00:00Z");
  const s = { ...unavailableProcessMemory(), state: "fresh" as const, sampled_at: "2026-12-10 10:00:00" };
  assert.equal(effectiveSnapshotState(s, t0 + 30_000), "fresh");
  assert.equal(effectiveSnapshotState(s, t0 + 30_001), "stale");
  assert.equal(effectiveSnapshotState({ ...s, sampled_at: null }, t0), "unavailable");
  assert.equal(effectiveSnapshotState({ ...s, state: "unsupported" }, t0 + 99_999), "unsupported");
});
