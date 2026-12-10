import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentStateUpdate, EngineEvent } from "@sheberhana/shared";
import { agyArgs, agyPermissions, createAntigravityAdapter } from "../src/engines/antigravity.ts";
import { AGY_HOOK_MATRIX, agyHooksPlan } from "../src/engines/agent-hooks/antigravity.ts";
import type { EngineJob, EngineSession } from "../src/engines/types.ts";

// agy без hooks (решение владельца): ни канала, ни файлов hooks, permissions на месте.
const STUB = `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "1.5.18"; exit 0; fi
printf "%s\\n" "$@" > "$STUB_OUT/args"
env | grep -E "^SHEBERHANA_AGENT_HOOK" > "$STUB_OUT/env" || true
ls -A "$PWD" > "$STUB_OUT/cwd"
echo '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
`;

function setup(role: EngineJob["role"] = "worker") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agyh-"));
  const out = path.join(root, "out");
  const wt = path.join(root, "wt");
  const tasks = path.join(root, ".tasks");
  for (const d of [out, wt, tasks]) fs.mkdirSync(d);
  const bin = path.join(root, "agy");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const states: AgentStateUpdate[] = [];
  const job: EngineJob = {
    role,
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: ["npm test"],
    session: {} as EngineSession,
    signal: new AbortController().signal,
    onAgentState: (u) => states.push(u),
  };
  const env = { ...process.env, STUB_OUT: out, SHEBERHANA_AGENT_HOOK_URL: "http://127.0.0.1:1/x", SHEBERHANA_AGENT_HOOK_TOKEN: "secret" };
  return { root, out, wt, bin, job, env, states };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const r: EngineEvent[] = [];
  for await (const e of it) r.push(e);
  return r;
}

test("матрица: hooks только из hooks.json, --settings их не несёт, на запуск не передать", () => {
  assert.equal(AGY_HOOK_MATRIX.settingsFlagCarriesHooks, false);
  assert.equal(AGY_HOOK_MATRIX.perRunInjection, false);
  assert.deepEqual(AGY_HOOK_MATRIX.unavailableStates, ["permission", "question"]);
  for (const v of [undefined, "1.5.18", "9.9.9"]) assert.equal(agyHooksPlan(v).enabled, false);
});

test("--settings: только permissions, ключа hooks нет, права прежние", () => {
  for (const role of ["worker", "reviewer", "lead"] as const) {
    const { job } = setup(role);
    const a = agyArgs(job);
    const s = JSON.parse(a[a.indexOf("--settings") + 1]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(s), ["permissions"]);
    assert.deepEqual(s.permissions, agyPermissions(job));
  }
});

test("запуск: процесс не получает адрес и токен канала, рабочая копия без .agents, состояние не шлётся", async (t) => {
  const e = setup();
  t.after(() => fs.rmSync(e.root, { recursive: true, force: true }));
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env: e.env }).run(e.job));
  assert.equal(events.at(-1)?.type, "end");
  assert.equal((events.at(-1) as Extract<EngineEvent, { type: "end" }>).exit_code, 0);
  assert.equal(fs.readFileSync(path.join(e.out, "env"), "utf8"), "");
  assert.equal(fs.readFileSync(path.join(e.out, "cwd"), "utf8"), "");
  assert.deepEqual(fs.readdirSync(e.wt), []);
  assert.deepEqual(e.states, []);
});

test("параллельные запуски: каждый без hooks и без общих файлов", async (t) => {
  const a = setup();
  const b = setup("reviewer");
  t.after(() => {
    for (const x of [a, b]) fs.rmSync(x.root, { recursive: true, force: true });
  });
  await Promise.all([
    collect(createAntigravityAdapter({ bin: a.bin, env: a.env }).run(a.job)),
    collect(createAntigravityAdapter({ bin: b.bin, env: b.env }).run(b.job)),
  ]);
  for (const x of [a, b]) {
    assert.equal(fs.readFileSync(path.join(x.out, "env"), "utf8"), "");
    assert.deepEqual(fs.readdirSync(x.wt), []);
    assert.deepEqual(x.states, []);
  }
});

test("отмена до старта: состояние не шлётся, процесс не запускается", async (t) => {
  const e = setup();
  t.after(() => fs.rmSync(e.root, { recursive: true, force: true }));
  const ac = new AbortController();
  ac.abort();
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env: e.env }).run({ ...e.job, signal: ac.signal }));
  assert.equal(events.length, 1);
  assert.equal(fs.existsSync(path.join(e.out, "args")), false);
  assert.deepEqual(e.states, []);
});
