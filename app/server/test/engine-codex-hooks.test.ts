import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentStateUpdate, EngineEvent } from "@sheberhana/shared";
import {
  CODEX_HOOK_ENTRY,
  CODEX_HOOK_EVENTS,
  CODEX_HOOK_ENV_EXCLUDE,
  codexHookArgs,
  codexHookCommand,
  codexHooksSupported,
  parseCodexVersion,
} from "../src/engines/agent-hooks/codex.ts";
import { createCodexAdapter } from "../src/engines/codex.ts";
import type { EngineJob } from "../src/engines/types.ts";

// Поддельный codex (node-скрипт, настоящий CLI и сеть не нужны): на `--version` печатает STUB_VERSION; на запуске
// пишет аргументы, CODEX_HOME и адрес канала, затем как настоящий CLI исполняет hook-команды из аргументов `-c hooks.*`
// в порядке STUB_EVENTS (настоящая команда hook — тот же модуль agent-hooks/codex.ts) и печатает завершённый ход.
// STUB_SELF_DELETE: после `--version` удаляет себя, чтобы запуск упал ENOENT.
const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const cp = require("node:child_process");
const a = process.argv.slice(2);
if (a[0] === "--version") {
  console.log("codex-cli " + process.env.STUB_VERSION);
  if (process.env.STUB_SELF_DELETE) fs.unlinkSync(process.argv[1]);
  process.exit(0);
}
fs.writeFileSync(process.env.STUB_OUT + ".args", JSON.stringify(a));
fs.writeFileSync(process.env.STUB_OUT + ".env", JSON.stringify({
  home: process.env.CODEX_HOME,
  url: process.env.SHEBERHANA_AGENT_HOOK_URL ?? null,
  token: process.env.SHEBERHANA_AGENT_HOOK_TOKEN ?? null,
}));
const cmds = {};
for (let i = 0; i < a.length; i++) {
  const m = a[i - 1] === "-c" && /^hooks\\.(\\w+)=.*?command = ("(?:[^"\\\\]|\\\\.)*")/.exec(a[i]);
  if (m) cmds[m[1]] = JSON.parse(m[2]);
}
for (const ev of (process.env.STUB_EVENTS || "").split(",").filter(Boolean)) {
  if (!cmds[ev]) continue;
  const r = cp.spawnSync("/bin/sh", ["-c", cmds[ev]], { env: process.env, encoding: "utf8" });
  if (r.status !== 0 || r.stdout !== "") { console.error("hook: код " + r.status + " stdout " + r.stdout); process.exit(9); }
}
if (process.env.STUB_SLEEP) { console.log('{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"hi"}}'); setTimeout(() => {}, 30000); }
else console.log('{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":1,"reasoning_output_tokens":0}}');
`;

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-hooks-home-"));
fs.mkdirSync(path.join(HOME, ".codex"));
fs.writeFileSync(path.join(HOME, ".codex", "auth.json"), `{"tokens":"test"}\n`);
process.on("exit", () => fs.rmSync(HOME, { recursive: true, force: true }));

interface Rig {
  root: string;
  bin: string;
  job: EngineJob;
  ac: AbortController;
  states: AgentStateUpdate[];
  env(extra?: Record<string, string>): NodeJS.ProcessEnv;
  args(): string[];
  seen(): { home: string; url: string | null; token: string | null };
}

function rig(t: { after(fn: () => void): void }, opts: { onState?: boolean; role?: EngineJob["role"] } = {}): Rig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-hooks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "codex");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const ac = new AbortController();
  const states: AgentStateUpdate[] = [];
  const ok = () => Promise.resolve({ ok: true, message: "ok" });
  const job: EngineJob = {
    role: opts.role ?? "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok },
    signal: ac.signal,
    ...(opts.onState === false ? {} : { onAgentState: (u: AgentStateUpdate) => void states.push(u) }),
  };
  return {
    root,
    bin,
    job,
    ac,
    states,
    env: (extra = {}) => ({ ...process.env, STUB_VERSION: "0.173.0", STUB_OUT: path.join(root, "out"), ...extra }),
    args: () => JSON.parse(fs.readFileSync(path.join(root, "out.args"), "utf8")) as string[],
    seen: () => JSON.parse(fs.readFileSync(path.join(root, "out.env"), "utf8")),
  };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/** Открытые TCP-серверы процесса: канал и доска не должны остаться после запуска. */
const servers = () => process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
/** Ждёт, пока число серверов станет равным n (закрытие серверов завершается на следующих тиках). */
async function serversSettle(n: number): Promise<number> {
  for (let i = 0; i < 60 && servers() !== n; i++) await new Promise((res) => setTimeout(res, 50));
  return servers();
}

const hasHooks = (a: string[]) => a.some((x) => x.startsWith("hooks.")) || a.includes("--dangerously-bypass-hook-trust");

test("версии: поддерживается не ниже проверенной 0.173.0, мусор — нет", () => {
  assert.deepEqual(parseCodexVersion("codex-cli 0.173.0"), [0, 173, 0]);
  assert.equal(parseCodexVersion("не версия"), null);
  for (const v of ["codex-cli 0.173.0", "0.173.1", "0.200.0", "1.0.0"]) assert.equal(codexHooksSupported(v), true, v);
  for (const v of ["codex-cli 0.172.0", "0.172.99", "", "Error: broken"]) assert.equal(codexHooksSupported(v), false, v);
});

test("матрица: четыре события; question не сообщается", () => {
  assert.deepEqual(CODEX_HOOK_EVENTS, {
    UserPromptSubmit: "working",
    PostToolUse: "working",
    PermissionRequest: "permission",
    Stop: "finished",
  });
  assert.ok(!Object.values(CODEX_HOOK_EVENTS).includes("question" as never));
});

test("аргументы hooks: по одному -c на событие, команда с кавычкой в пути цела, без секретов и файлов", () => {
  const args = codexHookArgs("/usr/bin/node", "/tmp/it's here/codex.ts");
  assert.equal(args.at(-1), "--dangerously-bypass-hook-trust");
  const hooks = args.filter((_, i) => args[i - 1] === "-c");
  assert.equal(hooks.length, 4);
  const stop = hooks.find((h) => h.startsWith("hooks.Stop="))!;
  assert.match(stop, /^hooks\.Stop=\[\{hooks = \[\{type = "command", command = ".*", timeout = 5\}\]\}\]$/);
  assert.equal(codexHookCommand("finished", "/usr/bin/node", "/tmp/it's here/codex.ts"), `'/usr/bin/node' '/tmp/it'\\''s here/codex.ts' finished`);
  assert.ok(!args.join(" ").includes("SHEBERHANA_AGENT_HOOK"), "адрес и токен в аргументы не попадают");
});

test("переходы: настоящая hook-команда доставляет working → permission → working → finished через канал", async (t) => {
  const r = rig(t);
  const before = await serversSettle(0);
  const events = await collect(
    createCodexAdapter({ bin: r.bin, home: HOME, env: r.env({ STUB_EVENTS: "UserPromptSubmit,PermissionRequest,PostToolUse,Stop" }) }).run(r.job),
  );
  assert.equal(events.at(-1)!.type, "end");
  assert.deepEqual((events.at(-1) as { exit_code: number }).exit_code, 0);
  assert.deepEqual(r.states, [
    { state: "working", source: "hook" },
    { state: "permission", source: "hook" },
    { state: "working", source: "hook" },
    { state: "finished", source: "hook" },
  ]);
  assert.equal(await serversSettle(before), before, "канал и доска закрыты после запуска");
  const seen = r.seen();
  assert.match(seen.url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/$/);
  await assert.rejects(fetch(seen.url!, { method: "POST", headers: { authorization: `Bearer ${seen.token}` }, body: "{}" }), "после выхода канал не принимает");
});

test("permissions, CODEX_HOME и вход сохранены; hooks только аргументами; окружение команд модели без канала", async (t) => {
  const r = rig(t);
  await collect(createCodexAdapter({ bin: r.bin, home: HOME, env: r.env() }).run(r.job));
  const a = r.args();
  assert.ok(a.includes("permissions.sheberhana_worker") === false && a.some((x) => x.startsWith("permissions.sheberhana_worker={")));
  assert.ok(a.includes('default_permissions="sheberhana_worker"'));
  assert.ok(a.includes("--dangerously-bypass-hook-trust"));
  assert.ok(a.includes(`shell_environment_policy.exclude=${JSON.stringify(["*KEY*", "*SECRET*", "*PASSWORD*", CODEX_HOOK_ENV_EXCLUDE])}`));
  assert.equal(a.at(-1), "-");
  assert.equal(r.seen().home, path.join(HOME, ".sheberhana", "codex-home"));
  assert.ok(fs.lstatSync(path.join(HOME, ".sheberhana", "codex-home", "auth.json")).isSymbolicLink());
  assert.equal(fs.existsSync(path.join(HOME, ".sheberhana", "codex-home", "config.toml")), false, "конфигурацию не пишем");
  assert.equal(fs.existsSync(path.join(HOME, ".sheberhana", "codex-home", "hooks.json")), false);
  assert.equal(fs.existsSync(path.join(HOME, ".codex", "config.toml")), false, "глобальные настройки не тронуты");
});

test("роль проверяющего: права только чтения сохранены вместе с hooks", async (t) => {
  const r = rig(t, { role: "reviewer" });
  await collect(createCodexAdapter({ bin: r.bin, home: HOME, env: r.env() }).run(r.job));
  const a = r.args();
  assert.ok(a.some((x) => x.startsWith("permissions.sheberhana_reader={extends = \":read-only\"")));
  assert.ok(a.includes('default_permissions="sheberhana_reader"'));
  assert.ok(a.includes("--dangerously-bypass-hook-trust"));
});

test("неподдерживаемая версия: запуск без hooks, без неизвестных флагов, состояние не придумывается", async (t) => {
  const r = rig(t);
  const before = await serversSettle(0);
  const events = await collect(
    createCodexAdapter({ bin: r.bin, home: HOME, env: r.env({ STUB_VERSION: "0.172.0", STUB_EVENTS: "Stop" }) }).run(r.job),
  );
  assert.equal((events.at(-1) as { exit_code: number }).exit_code, 0);
  assert.equal(hasHooks(r.args()), false);
  assert.equal(r.seen().url, null);
  assert.equal(r.seen().token, null);
  assert.ok(r.args().includes('shell_environment_policy.exclude=["*KEY*","*SECRET*","*PASSWORD*"]'));
  assert.deepEqual(r.states, []);
  assert.equal(await serversSettle(before), before);
});

test("задача без onAgentState: канал не открывается, версия не опрашивается впустую", async (t) => {
  const r = rig(t, { onState: false });
  await collect(createCodexAdapter({ bin: r.bin, home: HOME, env: r.env() }).run(r.job));
  assert.equal(hasHooks(r.args()), false);
  assert.equal(r.seen().url, null);
});

test("два параллельных запуска: у каждого свой канал и токен, состояния не смешиваются", async (t) => {
  const a = rig(t);
  const b = rig(t);
  const ev = { STUB_EVENTS: "UserPromptSubmit,Stop" };
  await Promise.all([
    collect(createCodexAdapter({ bin: a.bin, home: HOME, env: a.env(ev) }).run(a.job)),
    collect(createCodexAdapter({ bin: b.bin, home: HOME, env: b.env({ STUB_EVENTS: "PermissionRequest" }) }).run(b.job)),
  ]);
  assert.deepEqual(a.states.map((s) => s.state), ["working", "finished"]);
  assert.deepEqual(b.states.map((s) => s.state), ["permission"]);
  assert.notEqual(a.seen().url, b.seen().url);
  assert.notEqual(a.seen().token, b.seen().token);
});

test("abort: канал закрыт, процесс остановлен", async (t) => {
  const r = rig(t);
  const before = await serversSettle(0);
  const run = collect(createCodexAdapter({ bin: r.bin, home: HOME, env: r.env({ STUB_SLEEP: "1" }) }).run(r.job));
  for (let i = 0; i < 100 && !fs.existsSync(path.join(r.root, "out.env")); i++) await new Promise((res) => setTimeout(res, 50));
  r.ac.abort();
  const events = await run;
  assert.equal((events.at(-1) as { error?: string }).error, "остановлен");
  assert.equal(await serversSettle(before), before);
  await assert.rejects(fetch(r.seen().url!, { method: "POST", headers: { authorization: `Bearer ${r.seen().token}` }, body: "{}" }));
});

test("потребитель прервал итерацию (return): канал закрыт", async (t) => {
  const r = rig(t);
  const before = await serversSettle(0);
  const it = createCodexAdapter({ bin: r.bin, home: HOME, env: r.env({ STUB_SLEEP: "1" }) }).run(r.job)[Symbol.asyncIterator]();
  const first = await it.next();
  assert.equal(first.done, false);
  assert.ok(r.seen().url);
  await it.return?.();
  assert.equal(await serversSettle(before), before);
  await assert.rejects(fetch(r.seen().url!, { method: "POST", headers: { authorization: `Bearer ${r.seen().token}` }, body: "{}" }));
});

test("ошибка spawn: канал закрыт, запуск завершается кодом 127", async (t) => {
  const r = rig(t);
  const before = await serversSettle(0);
  const events = await collect(createCodexAdapter({ bin: r.bin, home: HOME, env: r.env({ STUB_SELF_DELETE: "1" }) }).run(r.job));
  const end = events.at(-1) as { exit_code: number; error?: string };
  assert.equal(end.exit_code, 127);
  assert.match(end.error ?? "", /codex не запустился/);
  assert.equal(await serversSettle(before), before);
});

test("команда hook: код 0 и пустой stdout даже без канала; точка входа — сам модуль", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [CODEX_HOOK_ENTRY, "finished"], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
