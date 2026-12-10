import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { listRegistrations, publishSnapshot, readSnapshot, registerProcess, resetMemoryRuntime } from "../src/memory/runtime.ts";

const owner = (key: string) => ({ kind: "runner" as const, key, name: "auto-1" });
beforeEach(() => resetMemoryRuntime());

test("начальный снимок unavailable, publish заменяет", () => {
  assert.equal(readSnapshot().state, "unavailable");
  const next = { ...readSnapshot(), state: "fresh" as const, sampled_at: "2026-12-10 10:00:00" };
  publishSnapshot(next);
  assert.equal(readSnapshot(), next);
});

test("release идемпотентен", () => {
  const rel = registerProcess(owner("a"), 100);
  assert.equal(listRegistrations().length, 1);
  rel();
  rel();
  assert.equal(listRegistrations().length, 0);
});

test("release старого поколения не удаляет новую регистрацию того же PID", () => {
  const old = registerProcess(owner("a"), 100);
  const fresh = registerProcess(owner("b"), 100);
  const [reg] = listRegistrations();
  assert.equal(reg?.owner.key, "b");
  old();
  assert.equal(listRegistrations().length, 1);
  assert.equal(listRegistrations()[0]?.owner.key, "b");
  fresh();
  assert.equal(listRegistrations().length, 0);
});

test("поколение растёт, плохой PID отвергается", () => {
  registerProcess(owner("a"), 1);
  registerProcess(owner("b"), 2);
  const gens = listRegistrations().map((r) => r.generation);
  assert.deepEqual(gens, [1, 2]);
  for (const pid of [0, -5, 1.5, Number.NaN]) assert.throws(() => registerProcess(owner("x"), pid), /bad pid/);
});
