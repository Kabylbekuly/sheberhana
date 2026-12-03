import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { createClaudeAdapter } from "../src/engines/claude.ts";
import type { EngineJob, EngineSession } from "../src/engines/types.ts";

// Ключ MCP хода чата приходит claude аргументом --mcp-config (SPR-59-SERVER-CHAT_HANDS). Если модель или CLI
// выведут его — в тексте, в шаге инструмента, в result с ошибкой или в stderr, — адаптер (run) заменяет его на
// qjk_*** до ленты и ошибки. Проверка — через настоящий run() с заглушкой claude, которая берёт ключ из своих аргументов.
// Песочница не нужна: путь sandbox-exec несуществующий и SHEBERHANA_ALLOW_UNSANDBOXED=1, ход без chatIsolation.

const KEY = `qjk_${"0123456789abcdef".repeat(4)}`;
const CONFIG = JSON.stringify({ mcpServers: { sheberhana: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: `Bearer ${KEY}` } } } });

// Заглушка: достаёт ключ из аргумента --mcp-config и печатает его во всех местах, откуда события идут в ленту.
const STUB = `#!/usr/bin/env bash
key=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--mcp-config" ]; then key="$(printf '%s' "$a" | grep -o 'qjk_[0-9a-f]*' | head -1)"; fi
  prev="$a"
done
[ -n "$key" ] || { echo "нет --mcp-config" >&2; exit 3; }
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"мой ключ %s"}]}}\\n' "$key"
printf '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"%s","path":"/tmp/%s"}}]}}\\n' "$key" "$key"
case "$STUB_MODE" in
  ok) printf '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"ок"}\\n' ;;
  fail)
    printf '{"type":"result","subtype":"error","is_error":true,"num_turns":1,"result":"сбой MCP: Bearer %s"}\\n' "$key"
    echo "stderr: Authorization: Bearer $key" >&2
    exit 1 ;;
  stderr)
    echo "stderr: Authorization: Bearer $key" >&2
    exit 2 ;;
esac
`;

const ok = () => Promise.resolve({ ok: true, message: "" });
const session: EngineSession = { note: ok, hold: ok, done: ok, approve: ok, reject: ok };

async function run(t: { after: (fn: () => void) => void }, mode: string): Promise<EngineEvent[]> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-claude-mcp-scrub-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const job: EngineJob = {
    role: "lead",
    readOnly: true,
    mcpConfig: CONFIG,
    agent: "главный",
    taskId: null,
    taskFile: null,
    cwd: root,
    outDir: root,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal: new AbortController().signal,
  };
  const env = { ...process.env, STUB_MODE: mode, SHEBERHANA_ALLOW_UNSANDBOXED: "1", SHEBERHANA_HOME: root };
  const adapter = createClaudeAdapter({ bin, env, sandboxExec: path.join(root, "нет-sandbox-exec") });
  const events: EngineEvent[] = [];
  for await (const e of adapter.run(job)) events.push(e);
  return events;
}

/** Ключа нет нигде в событиях; заглушка его действительно получила (есть qjk_***). */
function assertScrubbed(events: EngineEvent[]) {
  const all = JSON.stringify(events);
  assert.ok(!all.includes(KEY), `ключ в событиях: ${all}`);
  assert.ok(!/qjk_[0-9a-f]/.test(all), all);
  assert.match(all, /qjk_\*\*\*/, "заглушка получила ключ из --mcp-config");
}

test("run: ключ MCP хода из --mcp-config вычищен из текста и шага (text, key)", async (t) => {
  const events = await run(t, "ok");
  assertScrubbed(events);
  const text = events.find((e) => e.type === "text");
  assert.ok(text && text.type === "text");
  assert.equal(text.text, "мой ключ qjk_***");
  const step = events.find((e) => e.type === "step");
  assert.ok(step && step.type === "step");
  assert.equal(step.text, "qjk_***");
  assert.equal(step.key, "qjk_*** path=/tmp/qjk_***");
  const end = events.at(-1);
  assert.ok(end && end.type === "end");
  assert.equal(end.exit_code, 0);
});

test("run: ключ MCP хода вычищен из ошибки — result с is_error и хвост stderr", async (t) => {
  const events = await run(t, "fail");
  assertScrubbed(events);
  const end = events.at(-1);
  assert.ok(end && end.type === "end");
  assert.equal(end.exit_code, 1);
  assert.match(end.error ?? "", /^сбой MCP: Bearer qjk_\*\*\*\nstderr: Authorization: Bearer qjk_\*\*\*$/);
});

test("run: ключ MCP хода вычищен из stderr без строки result", async (t) => {
  const events = await run(t, "stderr");
  assertScrubbed(events);
  const end = events.at(-1);
  assert.ok(end && end.type === "end");
  assert.equal(end.exit_code, 2);
  assert.equal(end.error, "stderr: Authorization: Bearer qjk_***");
});
