import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentStateUpdate, EngineEvent } from "@sheberhana/shared";
import { agentHooksArgs, agentHooksProfile, CLAUDE_HOOK_EVENTS, claudeHookCommand, claudeHooksSettings } from "../src/engines/agent-hooks/claude.ts";
import { AGENT_HOOK_TOKEN_ENV, AGENT_HOOK_URL_ENV } from "../src/engines/agent-hooks/launcher.ts";
import { createClaudeAdapter } from "../src/engines/claude.ts";
import { createClaudeApiAdapter } from "../src/engines/claude-api.ts";
import { createClaudeApiProxy } from "../src/engines/claude-api-proxy.ts";
import { createQwenAdapter } from "../src/engines/qwen.ts";
import type { EngineJob, EngineSession } from "../src/engines/types.ts";

// Поддельный CLI: читает --settings, по STUB_EVENTS («Событие» или «Событие:matcher-значение» через запятую) запускает
// подходящие команды hooks так же, как claude (по regex matcher), пишет argv и окружение в файлы и отвечает result.
// Реальный claude и платные вызовы не используются.
const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.STUB_ARGS, JSON.stringify(args));
fs.writeFileSync(process.env.STUB_ENV, JSON.stringify({ url: process.env.${AGENT_HOOK_URL_ENV} ?? null, token: process.env.${AGENT_HOOK_TOKEN_ENV} ?? null }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "старт" }] } }));
const i = args.indexOf("--settings");
const settings = i >= 0 ? JSON.parse(args[i + 1]) : { hooks: {} };
// пользовательские hooks из «своего» источника настроек (STUB_USER_SETTINGS) складываются с переданными
if (process.env.STUB_USER_SETTINGS) {
  const u = JSON.parse(fs.readFileSync(process.env.STUB_USER_SETTINGS, "utf8"));
  for (const [ev, list] of Object.entries(u.hooks ?? {})) (settings.hooks[ev] ??= []).push(...list);
}
const ran = [];
const fire = (spec) => {
  const [ev, value = ""] = spec.split(":");
  for (const entry of settings.hooks?.[ev] ?? []) {
    if (entry.matcher !== undefined && !new RegExp(entry.matcher).test(value)) continue;
    for (const h of entry.hooks) {
      const r = spawnSync("sh", ["-c", h.command], { env: process.env, encoding: "utf8" });
      ran.push({ spec, status: r.status, stdout: r.stdout });
    }
  }
};
for (const spec of (process.env.STUB_EVENTS ?? "").split(",").filter(Boolean)) {
  if (spec === "WAIT") { fs.writeFileSync(process.env.STUB_WAITING, "1"); while (!fs.existsSync(process.env.STUB_GO)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); continue; }
  fire(spec);
}
fs.writeFileSync(process.env.STUB_RAN, JSON.stringify(ran));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
`;

const ok = () => Promise.resolve({ ok: true, message: "" });
const session: EngineSession = { note: ok, hold: ok, done: ok, approve: ok, reject: ok };

function setup(events: string, extra: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-claude-hooks-"));
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const states: AgentStateUpdate[] = [];
  const ac = new AbortController();
  const job: EngineJob = {
    role: "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "ЗАДАНИЕ",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal: ac.signal,
    onAgentState: (u) => states.push(u),
  };
  const f = (n: string) => path.join(root, n);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SHEBERHANA_HOME: f("home"),
    STUB_ARGS: f("args"),
    STUB_ENV: f("env"),
    STUB_RAN: f("ran"),
    STUB_WAITING: f("waiting"),
    STUB_GO: f("go"),
    STUB_EVENTS: events,
    ...extra,
  };
  return {
    root,
    bin,
    job,
    env,
    ac,
    states,
    f,
    args: () => JSON.parse(fs.readFileSync(f("args"), "utf8")) as string[],
    childEnv: () => JSON.parse(fs.readFileSync(f("env"), "utf8")) as { url: string | null; token: string | null },
    ran: () => JSON.parse(fs.readFileSync(f("ran"), "utf8")) as { spec: string; status: number; stdout: string }[],
  };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const SEQUENCE = "UserPromptSubmit,PreToolUse:Bash,PostToolUse:Bash,PreToolUse:AskUserQuestion,Notification:permission_prompt,Notification:idle_prompt,PreToolUse:Read,Stop";

test("профиль: подтверждены claude и claude-api, у qwen и чужих движков hooks нет", () => {
  assert.equal(agentHooksProfile("claude"), "claude");
  assert.equal(agentHooksProfile("claude-api"), "claude");
  assert.equal(agentHooksProfile("qwen"), null);
  assert.equal(agentHooksProfile("antigravity"), null);
  assert.equal(agentHooksProfile("toString"), null);
  assert.deepEqual(agentHooksArgs("qwen"), []);
  assert.equal(agentHooksArgs("claude")[0], "--settings");
});

test("настройки: JSON идемпотентен, секретов нет, события и matcher различают состояния", () => {
  const a = agentHooksArgs("claude");
  assert.deepEqual(a, agentHooksArgs("claude"));
  const s = claudeHooksSettings();
  assert.deepEqual(Object.keys(s.hooks).sort(), ["Notification", "PostToolUse", "PreToolUse", "Stop", "UserPromptSubmit"]);
  assert.ok(!a[1]!.includes("token") || !a[1]!.includes("SHEBERHANA_AGENT_HOOK_TOKEN="), "токен только в окружении");
  // matcher'ы PreToolUse не пересекаются: вопрос — только question, остальное — working
  const pre = CLAUDE_HOOK_EVENTS.filter((h) => h.event === "PreToolUse");
  for (const tool of ["Bash", "Read", "mcp__x__y", "AskUserQuestion", "AskUserQuestionX"]) {
    const hit = pre.filter((h) => new RegExp(h.matcher).test(tool)).map((h) => h.state);
    assert.deepEqual(hit, [tool === "AskUserQuestion" ? "question" : "working"], tool);
  }
  const notif = CLAUDE_HOOK_EVENTS.find((h) => h.event === "Notification")!;
  assert.ok(new RegExp(notif.matcher).test("permission_prompt"));
  assert.ok(!new RegExp(notif.matcher).test("idle_prompt"));
  assert.match(claudeHookCommand("finished", "/a b/node'x"), /^'\/a b\/node'\\''x' -e /);
});

test("запуск: --settings и окружение канала у процесса, состояния по событиям, а не по тексту", async () => {
  const e = setup(SEQUENCE);
  const events = await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run(e.job));
  assert.equal(events.at(-1)?.type, "end");
  assert.equal((events.at(-1) as { exit_code: number }).exit_code, 0);
  const args = e.args();
  const i = args.indexOf("--settings");
  assert.ok(i > 0);
  assert.deepEqual(JSON.parse(args[i + 1]!), claudeHooksSettings());
  // остальные ключи не тронуты
  assert.ok(args.includes("--setting-sources") && args.includes("--allowedTools"));
  const ce = e.childEnv();
  assert.match(ce.url!, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.match(ce.token!, /^[0-9a-f]{64}$/);
  assert.ok(!args.join(" ").includes(ce.token!), "токен не в аргументах");
  // каждый hook завершился с кодом 0 и пустым stdout
  for (const r of e.ran()) assert.deepEqual([r.status, r.stdout], [0, ""], r.spec);
  assert.deepEqual(
    e.states.map((s) => s.state),
    ["working", "question", "permission", "working", "finished"],
  );
  assert.ok(e.states.every((s) => s.source === "hook"));
});

test("несколько ходов: после Stop новый ход снова working", async () => {
  const e = setup("UserPromptSubmit,Stop,UserPromptSubmit,PreToolUse:Bash,Stop");
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run(e.job));
  assert.deepEqual(
    e.states.map((s) => s.state),
    ["working", "finished", "working", "finished"],
  );
});

test("живой режим stream-json: канал и --settings те же, запрос из -p ушёл в stdin", async () => {
  const e = setup("UserPromptSubmit,Stop");
  const live = { attach: () => () => {}, idle: async () => null };
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run({ ...e.job, live }));
  const args = e.args();
  assert.ok(args.includes("--input-format") && args.includes("--settings"));
  assert.ok(!args.includes("ЗАДАНИЕ"));
  assert.deepEqual(e.states.map((s) => s.state), ["working", "finished"]);
});

test("без onAgentState hooks не подключаются: нет --settings и окружения канала", async () => {
  const e = setup("UserPromptSubmit");
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run({ ...e.job, onAgentState: undefined }));
  assert.ok(!e.args().includes("--settings"));
  assert.deepEqual(e.childEnv(), { url: null, token: null });
});

test("qwen: ключ --settings не отправляется, канала нет, состояние неизвестно", async () => {
  const e = setup("UserPromptSubmit,Stop");
  await collect(createQwenAdapter({ bin: e.bin, env: e.env }).run(e.job));
  assert.ok(!e.args().includes("--settings"));
  assert.deepEqual(e.childEnv(), { url: null, token: null });
  assert.deepEqual(e.states, []);
});

test("чужие hooks сохраняются: источник пользователя не затронут и его hook тоже срабатывает", async () => {
  const e = setup("Stop", { STUB_USER_SETTINGS: "" });
  const user = e.f("user-settings.json");
  const mine = e.f("mine");
  const userJson = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `echo own > ${JSON.stringify(mine)}` }] }] } });
  fs.writeFileSync(user, userJson);
  e.env.STUB_USER_SETTINGS = user;
  // «домашние» настройки пользователя рядом: адаптер их не читает и не пишет
  const home = path.join(e.root, "fakehome", ".claude");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), "{}");
  const before = fs.readdirSync(home);
  await collect(createClaudeAdapter({ bin: e.bin, env: { ...e.env, HOME: path.join(e.root, "fakehome") } }).run(e.job));
  assert.equal(fs.readFileSync(mine, "utf8"), "own\n");
  assert.deepEqual(e.states.map((s) => s.state), ["finished"]);
  assert.equal(fs.readFileSync(user, "utf8"), userJson);
  assert.deepEqual(fs.readdirSync(home), before);
  assert.equal(fs.readFileSync(path.join(home, "settings.json"), "utf8"), "{}");
});

test("параллельные запуски: у каждого свой канал и свои состояния", async () => {
  const a = setup("UserPromptSubmit,Stop");
  const b = setup("UserPromptSubmit,PreToolUse:AskUserQuestion");
  await Promise.all([
    collect(createClaudeAdapter({ bin: a.bin, env: a.env }).run(a.job)),
    collect(createClaudeAdapter({ bin: b.bin, env: b.env }).run(b.job)),
  ]);
  assert.deepEqual(a.states.map((s) => s.state), ["working", "finished"]);
  assert.deepEqual(b.states.map((s) => s.state), ["working", "question"]);
  assert.notEqual(a.childEnv().url, b.childEnv().url);
  assert.notEqual(a.childEnv().token, b.childEnv().token);
});

test("после end канал закрыт: поздний вызов hook не доходит до callback", async () => {
  const e = setup("UserPromptSubmit");
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run(e.job));
  const { url, token } = e.childEnv();
  const before = e.states.length;
  const r = await fetch(url!, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ state: "question", source: "hook" }) }).catch(() => null);
  assert.ok(r === null || r.status === 401);
  assert.equal(e.states.length, before);
});

test("abort: канал закрыт, позднее событие не меняет состояние", async () => {
  const e = setup("UserPromptSubmit,WAIT,Stop");
  const run = collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run(e.job));
  for (let i = 0; i < 300 && !fs.existsSync(e.f("waiting")); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(e.f("waiting")));
  e.ac.abort();
  const events = await run;
  assert.equal((events.at(-1) as { error?: string }).error, "остановлен");
  const { url, token } = e.childEnv();
  const r = await fetch(url!, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ state: "finished", source: "hook" }) }).catch(() => null);
  assert.ok(r === null || r.status === 401);
  assert.deepEqual(e.states.map((s) => s.state), ["working"]);
  fs.writeFileSync(e.f("go"), "1");
});

test("ошибка запуска и ранний выход потребителя: канал закрывается", async () => {
  // нет бинаря → end с ошибкой, канал не держит процесс и порт закрыт
  const e = setup("");
  const events = await collect(createClaudeAdapter({ bin: path.join(e.root, "нет-такого"), env: e.env }).run(e.job));
  assert.equal(events.at(-1)?.type, "end");
  // потребитель ушёл после первого события
  const w = setup("UserPromptSubmit,WAIT,Stop");
  for await (const ev of createClaudeAdapter({ bin: w.bin, env: w.env }).run(w.job)) {
    if (ev.type === "text") break;
  }
  for (let i = 0; i < 300 && !fs.existsSync(w.f("waiting")); i++) await new Promise((r) => setTimeout(r, 20));
  const { url, token } = w.childEnv();
  const r = await fetch(url!, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ state: "finished", source: "hook" }) }).catch(() => null);
  assert.ok(r === null || r.status === 401);
  fs.writeFileSync(w.f("go"), "1");
});

test("claude-api наследует hooks: тот же --settings без платного API", async (t) => {
  const e = setup("UserPromptSubmit,Stop");
  const keyFile = e.f("home/anthropic-key");
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, "sk-ant-test-not-real\n", { mode: 0o600 });
  const proxy = createClaudeApiProxy({ keyFile, upstream: "http://127.0.0.1:9" });
  t.after(() => proxy.close());
  const adapter = createClaudeApiAdapter({ bin: e.bin, env: e.env, keyFile, proxy });
  await collect(adapter.run(e.job));
  const args = e.args();
  const i = args.indexOf("--settings");
  assert.ok(i > 0);
  assert.deepEqual(JSON.parse(args[i + 1]!), claudeHooksSettings());
  assert.deepEqual(e.states.map((s) => s.state), ["working", "finished"]);
});
