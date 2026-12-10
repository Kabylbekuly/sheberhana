import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentStateSchema,
  AgentStateSnapshotSchema,
  AgentStateUpdateSchema,
  RunnerSchema,
  ServerEventSchema,
  nextAgentState,
} from "../src/index.ts";

const base = { project_id: 1, name: "auto-1", task_id: null, alive: true, idle: false };
const snap = { state: "question", source: "hook", run_id: 7, updated_at: "2026-12-10 15:00:00" };

test("четыре состояния и неизвестное значение", () => {
  for (const s of ["working", "permission", "question", "finished"]) assert.ok(AgentStateSchema.safeParse(s).success);
  assert.ok(!AgentStateSchema.safeParse("idle").success);
  assert.ok(!AgentStateSchema.safeParse(null).success);
});

test("update: источник только hook, лишних полей времени нет", () => {
  assert.ok(AgentStateUpdateSchema.safeParse({ state: "working", source: "hook" }).success);
  assert.ok(!AgentStateUpdateSchema.safeParse({ state: "working", source: "stdout" }).success);
  assert.ok(!AgentStateUpdateSchema.safeParse({ source: "hook" }).success);
});

test("снимок: run_id и время валидируются", () => {
  assert.ok(AgentStateSnapshotSchema.safeParse(snap).success);
  assert.ok(!AgentStateSnapshotSchema.safeParse({ ...snap, run_id: 0 }).success);
  assert.ok(!AgentStateSnapshotSchema.safeParse({ ...snap, run_id: 1.5 }).success);
  assert.ok(!AgentStateSnapshotSchema.safeParse({ ...snap, updated_at: "вчера" }).success);
  assert.ok(!AgentStateSnapshotSchema.safeParse({ ...snap, state: "done" }).success);
  const { run_id: _r, ...noRun } = snap;
  assert.ok(!AgentStateSnapshotSchema.safeParse(noRun).success);
});

test("старый Runner без agent_state валиден; null и снимок тоже", () => {
  assert.ok(RunnerSchema.safeParse(base).success);
  assert.ok(RunnerSchema.safeParse({ ...base, agent_state: null }).success);
  const r = RunnerSchema.parse({ ...base, agent_state: snap });
  assert.equal(r.agent_state?.state, "question");
  assert.ok(!RunnerSchema.safeParse({ ...base, agent_state: { ...snap, state: "x" } }).success);
});

test("runner.state сериализуется со снимком и без него", () => {
  const withSnap = ServerEventSchema.parse(JSON.parse(JSON.stringify({ type: "runner.state", ...base, agent_state: snap })));
  assert.equal(withSnap.type === "runner.state" && withSnap.agent_state?.run_id, 7);
  const old = ServerEventSchema.parse({ type: "runner.state", ...base });
  assert.equal(old.type === "runner.state" && old.agent_state, undefined);
});

test("переходы: finished — конец хода, новый ход даёт working, вывод не снимает ожидание", () => {
  const upd = (state: "working" | "permission" | "question" | "finished") =>
    ({ kind: "update", update: { state, source: "hook" } }) as const;
  assert.equal(nextAgentState(null, upd("working")), "working");
  assert.equal(nextAgentState("working", upd("permission")), "permission");
  assert.equal(nextAgentState("permission", { kind: "output" }), "permission");
  assert.equal(nextAgentState("question", { kind: "output" }), "question");
  assert.equal(nextAgentState(null, { kind: "output" }), null);
  assert.equal(nextAgentState("working", upd("finished")), "finished");
  assert.equal(nextAgentState("finished", { kind: "output" }), "finished");
  assert.equal(nextAgentState("finished", { kind: "turn_started" }), "working");
  assert.equal(nextAgentState("question", { kind: "turn_started" }), "working");
});
