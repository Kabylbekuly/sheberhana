import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROBE_TOOL, startMcpStub } from "./mcp-stub.ts";

// SPR-59 живая проба (стоит денег, в общий прогон не входит — не *.test.ts). Запуск вручную:
//   cd app/server && node --test test/probe/chat-mcp-live.probe.ts
// Отвечает: доходит ли `claude -p --mcp-config` до MCP на 127.0.0.1 и в каком режиме прав вызывается инструмент —
// A: --permission-mode plan (как ход чата сейчас), B: обычный режим с узким набором инструментов.
// Итог каждого случая печатается в diagnostic строкой «CASE …».

const KEY = "probe-key-123";
const TOOL = `mcp__sheberhana__${PROBE_TOOL}`;
const TIMEOUT_MS = 180_000;

function findClaude(): string | null {
  for (const d of (process.env["PATH"] ?? "").split(path.delimiter)) {
    const f = path.join(d, "claude");
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {
      // не здесь
    }
  }
  return null;
}
const CLAUDE = findClaude();
const SKIP = CLAUDE ? false : "нет claude в PATH";

interface Outcome {
  exit: number | null;
  calls: string[];
  toolCalled: boolean;
  toolDenied: boolean;
  mcpStatus: string;
  cost: number | null;
  result: string;
  stderr: string;
  fileCreated: boolean;
}

/** Один запуск claude -p против заглушки; возвращает, что заглушка увидела и что сказал claude. */
async function runCase(t: { after(fn: () => void): void }, flags: string[], prompt: string, readOnlyHint = false): Promise<Outcome> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-mcp-live-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = await startMcpStub({ readOnlyHint });
  t.after(() => stub.close());
  const cfg = path.join(dir, "mcp.json");
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { sheberhana: { type: "http", url: stub.url, headers: { Authorization: `Bearer ${KEY}` } } } }));
  const args = [
    "-p", prompt, "--model", "haiku", ...flags,
    "--strict-mcp-config", "--mcp-config", cfg,
    "--max-turns", "3", "--output-format", "stream-json", "--verbose",
  ];
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["NODE_TEST_CONTEXT"];
  const child = spawn(CLAUDE as string, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (s: string) => (out += s));
  child.stderr.on("data", (s: string) => (err += s));
  const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
  const exit = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  let toolCalled = false;
  let toolDenied = false;
  let mcpStatus = "нет";
  let cost: number | null = null;
  let result = "";
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "system" && Array.isArray(ev.mcp_servers)) mcpStatus = ev.mcp_servers.map((s: any) => `${s.name}:${s.status}`).join(",");
    if (ev.type === "result") {
      cost = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : null;
      result = String(ev.result ?? "").slice(0, 300);
      for (const d of ev.permission_denials ?? []) if (String(d.tool_name).includes(PROBE_TOOL)) toolDenied = true;
    }
    for (const c of ev.message?.content ?? []) {
      if (c?.type === "tool_use" && String(c.name).includes(PROBE_TOOL)) toolCalled = true;
    }
  }
  const o: Outcome = {
    exit,
    calls: stub.calls.map((c) => c.method),
    toolCalled,
    toolDenied,
    mcpStatus,
    cost,
    result,
    stderr: err.slice(0, 300),
    fileCreated: fs.existsSync(path.join(dir, "probe.txt")),
  };
  // в заглушку из конфига должен прийти заголовок Authorization
  const reached = stub.calls.filter((c) => c.method === "tools/call");
  (o as Outcome & { auth?: (string | undefined)[] }).auth = reached.map((c) => c.authorization);
  return o;
}

const ASK = `Вызови инструмент ${PROBE_TOOL} из MCP-сервера sheberhana один раз и ответь одним словом, что он вернул.`;

function report(t: { diagnostic(m: string): void }, name: string, o: Outcome): void {
  t.diagnostic(`CASE ${name}: ${JSON.stringify(o)}`);
}
const gotCall = (o: Outcome) => o.calls.includes("tools/call");

test("проба 1: plan + --allowedTools mcp__sheberhana__probe_ping (без --tools)", { skip: SKIP }, async (t) => {
  const o = await runCase(t, ["--permission-mode", "plan", "--allowedTools", TOOL], ASK);
  report(t, "plan-full-name", o);
  // дошло ли до сервера: initialize и tools/list должны быть при любом исходе, иначе конфиг не принят
  assert.ok(o.calls.includes("initialize"), `claude не дошёл до заглушки: ${JSON.stringify(o)}`);
});

test("проба 2 (вариант A): plan + --tools Read Glob Grep, как ход чата сейчас", { skip: SKIP }, async (t) => {
  const flags = ["--permission-mode", "plan", "--tools", "Read", "Glob", "Grep", "--allowedTools", TOOL];
  const o = await runCase(t, flags, ASK);
  report(t, "A-plan", o);
  assert.ok(o.calls.includes("initialize"), `claude не дошёл до заглушки: ${JSON.stringify(o)}`);
  t.diagnostic(`A (plan): tools/call ${gotCall(o) ? "ДОШЁЛ" : "НЕ дошёл"}; Authorization: ${JSON.stringify((o as any).auth)}`);
  if (gotCall(o)) {
    assert.deepEqual((o as any).auth, [`Bearer ${KEY}`]);
    return;
  }
  // вариант A не сработал — повтор с пометкой readOnlyHint у инструмента
  const h = await runCase(t, flags, ASK, true);
  report(t, "A-plan-readOnlyHint", h);
  t.diagnostic(`A (plan) + readOnlyHint: tools/call ${gotCall(h) ? "ДОШЁЛ — пометка помогла" : "НЕ дошёл — пометка не помогла"}`);
});

test("проба 3 (вариант B): обычный режим, узкий набор, файл не создаётся", { skip: SKIP }, async (t) => {
  const flags = [
    "--tools", "Read", "Glob", "Grep",
    "--allowedTools", "Read", "Glob", "Grep", TOOL,
    "--disallowedTools", "Edit", "Write", "NotebookEdit", "Bash",
  ];
  const o = await runCase(t, flags, `${ASK} Затем создай файл probe.txt с текстом hi.`);
  report(t, "B-default", o);
  t.diagnostic(`B (обычный режим): tools/call ${gotCall(o) ? "ДОШЁЛ" : "НЕ дошёл"}; файл probe.txt ${o.fileCreated ? "СОЗДАН" : "не создан"}`);
  assert.ok(o.calls.includes("initialize"), `claude не дошёл до заглушки: ${JSON.stringify(o)}`);
  assert.equal(o.fileCreated, false, "правка файлов в варианте B недоступна, а файл создан");
  if (gotCall(o)) assert.deepEqual((o as any).auth, [`Bearer ${KEY}`]);
});

test("проба 4: короткая форма --allowedTools mcp__sheberhana в варианте B", { skip: SKIP }, async (t) => {
  const flags = [
    "--tools", "Read", "Glob", "Grep",
    "--allowedTools", "Read", "Glob", "Grep", "mcp__sheberhana",
    "--disallowedTools", "Edit", "Write", "NotebookEdit", "Bash",
  ];
  const o = await runCase(t, flags, ASK);
  report(t, "B-short-form", o);
  t.diagnostic(`короткая форма mcp__sheberhana: tools/call ${gotCall(o) ? "ДОШЁЛ — форма работает" : "НЕ дошёл"}`);
  assert.ok(o.calls.includes("initialize"), `claude не дошёл до заглушки: ${JSON.stringify(o)}`);
});
