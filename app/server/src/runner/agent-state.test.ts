import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentState } from "@sheberhana/shared";
import { createAgentStates } from "./agent-state.ts";

const hook = (state: AgentState) => ({ state, source: "hook" as const });

function sink() {
  const calls: [number, AgentState, string][] = [];
  return { calls, fn: (r: number, s: AgentState, at: string) => void calls.push([r, s, at]) };
}

test("смена состояния доходит до приёмника с временем", () => {
  const s = createAgentStates();
  const k = sink();
  const ch = s.open(1, "a", 7, k.fn);
  assert.equal(ch.update(hook("working")), true);
  assert.equal(ch.update(hook("question")), true);
  assert.deepEqual(k.calls.map((c) => [c[0], c[1]]), [[7, "working"], [7, "question"]]);
  assert.match(k.calls[0]![2], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("повтор того же состояния не пишется, но сигнал принят", () => {
  const s = createAgentStates();
  const k = sink();
  const ch = s.open(1, "a", 7, k.fn);
  ch.update(hook("working"));
  assert.equal(ch.update(hook("working")), true);
  ch.update(hook("finished"));
  ch.update(hook("working"));
  assert.deepEqual(k.calls.map((c) => c[1]), ["working", "finished", "working"]);
});

test("сигнал прежней попытки не пишется", () => {
  const s = createAgentStates();
  const k = sink();
  const old = s.open(1, "a", 7, k.fn);
  const fresh = s.open(1, "a", 7, k.fn);
  assert.equal(old.update(hook("working")), false);
  assert.equal(k.calls.length, 0);
  fresh.update(hook("working"));
  assert.equal(k.calls.length, 1);
  fresh.close();
  assert.equal(fresh.update(hook("finished")), false);
  assert.equal(k.calls.length, 1);
});

test("сбой приёмника не ломает приём сигнала", () => {
  const s = createAgentStates();
  const ch = s.open(1, "a", 7, () => {
    throw new Error("db down");
  });
  assert.equal(ch.update(hook("working")), true);
  assert.equal(s.get(1, "a")?.state, "working");
});

test("без приёмника работает как раньше", () => {
  const s = createAgentStates();
  const ch = s.open(1, "a", 7);
  assert.equal(ch.update(hook("permission")), true);
  assert.equal(s.get(1, "a")?.state, "permission");
});
