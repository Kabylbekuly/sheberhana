import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { permissionRule } from "../src/core/permission-request.ts";
import { claudeArgs, parseLine } from "../src/engines/claude.ts";
import { withMessageUsage } from "../src/engines/claude-stream.ts";
import { QWEN_DEFAULT_MODEL, createQwenAdapter, qwenArgs } from "../src/engines/qwen.ts";
import { probeSandbox } from "../src/engines/sandbox.ts";
import type { EngineJob, EngineRole } from "../src/engines/types.ts";

// Запуски ниже идут через настоящий sandbox-exec: при проверке в песочнице вложенная не применяется —
// пропуск по фактической пробе, как в engine-sandbox.test.ts (решение владельца 02.12.2026).
const REAL_PROBE = await probeSandbox();
const REAL_SKIP = REAL_PROBE === "missing"
  ? "нет /usr/bin/sandbox-exec"
  : REAL_PROBE === "nested"
    ? "вложенная песочница недоступна (проверка уже в песочнице)"
    : false;

// Движок qwen — адаптер claude с бинарём Qwen Code и переводом ключей (engines/qwen.ts).
// Поток заглушки — как у qwen 1.0.0-preview.2 в пробе 04.12.2026: в result расход нулевой, токены — в сообщениях,
// у сообщения несколько кусков с одним id, расход — в последнем.

const STUB = `#!/usr/bin/env bash
printf "%s\\n" "$@" > "$STUB_ARGS"
cat "$STUB_STREAM"
`;

const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const msg = (id: string, content: unknown[], usage: Record<string, number>, stop: string | null) =>
  JSON.stringify({ type: "assistant", message: { id, model: "qwen3.8-flash", stop_reason: stop, content, usage } });

const STREAM = [
  JSON.stringify({ type: "system", subtype: "init", model: "Qwen3.8-Flash", session_id: "d0258e8d-a42d-4da7-9a20-aee00f79785b" }),
  msg("chatcmpl-1", [{ type: "thinking", thinking: "думаю", signature: "" }], zero, null),
  msg("chatcmpl-1", [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "/t/a.md" } }],
    { input_tokens: 8303, output_tokens: 115, cache_read_input_tokens: 8192, cache_creation_input_tokens: 0 }, "tool_use"),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }] } }),
  msg("chatcmpl-2", [{ type: "text", text: "Готово" }], zero, null),
  msg("chatcmpl-2", [], { input_tokens: 8975, output_tokens: 150, cache_read_input_tokens: 8192, cache_creation_input_tokens: 0 }, "end_turn"),
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 2,
    result: "Готово",
    total_cost_usd: 0,
    usage: zero,
    modelUsage: { "qwen3.8-flash": { inputTokens: 0, outputTokens: 0 } },
    permission_denials: [{ tool_name: "Bash", tool_input: { command: "touch b.txt" }, message: "Allow Bash to run: touch b.txt?" }],
    session_id: "d0258e8d-a42d-4da7-9a20-aee00f79785b",
  }),
].join("\n") + "\n";

function job(role: EngineRole = "worker", extra: Partial<EngineJob> = {}): EngineJob {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-qwen-"));
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const ok = () => Promise.resolve({ ok: true, message: "ok" });
  return {
    role,
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: root,
    prompt: "задание",
    maxTurns: 42,
    mainBranch: "main",
    allowedCommands: ["npm test"],
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok },
    signal: new AbortController().signal,
    ...extra,
  };
}

/** Список claude: значения после `key` до следующего ключа. */
function listed(args: string[], key: string): string[] {
  const i = args.indexOf(key);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < args.length && !args[j]!.startsWith("--"); j++) out.push(args[j]!);
  return out;
}

/** Повторяемый ключ Qwen: значение сразу после каждого `key`. */
function repeated(args: string[], key: string): string[] {
  return args.flatMap((a, i) => (a === key ? [args[i + 1]!] : []));
}

/** Аргументы без списков разрешений (claude) и без их повторов (qwen) — остальное должно совпасть. */
function rest(args: string[], lists: string[], pairs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (pairs.includes(a)) i++;
    else if (lists.includes(a)) while (i + 1 < args.length && !args[i + 1]!.startsWith("--")) i++;
    else if (a !== "--verbose") out.push(a);
  }
  return out;
}

test("qwenArgs: без --verbose; списки разрешений — повторами ключа через дефис; остальное — как у claude", () => {
  const jobs: [string, EngineJob][] = [
    ["worker", job("worker", { model: "qwen4-max", kbDir: "/kb" })],
    ["reviewer", job("reviewer", { model: "qwen4-max" })],
    ["lead", job("lead", { model: "qwen4-max", outDir: "/plan" })],
    ["линза", job("reviewer", { model: "qwen4-max", readOnly: true })],
    ["ход чата", job("worker", { model: "qwen4-max", readOnly: true, noShell: true })],
  ];
  for (const [name, j] of jobs) {
    const claude = claudeArgs(j);
    const args = qwenArgs(j);
    assert.ok(!args.includes("--verbose") && !args.includes("--allowedTools") && !args.includes("--disallowedTools"), name);
    assert.deepEqual(repeated(args, "--allowed-tools"), listed(claude, "--allowedTools"), name);
    assert.deepEqual(repeated(args, "--disallowed-tools"), listed(claude, "--disallowedTools"), name);
    assert.ok(repeated(args, "--allowed-tools").length > 0, name);
    assert.deepEqual(
      rest(args, [], ["--allowed-tools", "--disallowed-tools"]),
      rest(claude, ["--allowedTools", "--disallowedTools"], []),
      name,
    );
    assert.equal(args[args.indexOf("--model") + 1], "qwen4-max", name);
  }
  // исполнитель: команда доски и команды проекта — каждая своим ключом
  const w = job("worker", { model: "qwen4-max" });
  const allow = repeated(qwenArgs(w), "--allowed-tools");
  assert.ok(allow.some((r) => /^Bash\(.+\/sheber:\*\)$/.test(r)), allow.join(" | "));
  assert.ok(allow.includes(permissionRule("npm test")));
  // линза: запреты на правку — тоже по одному
  assert.deepEqual(repeated(qwenArgs(job("reviewer", { readOnly: true })), "--disallowed-tools"), ["Edit", "Write", "NotebookEdit"]);
  // ход без инструментов (⌘K): пустой --tools остаётся, разрешений нет
  const text = qwenArgs(job("worker", { readOnly: true, textOnly: true }));
  assert.equal(text[text.indexOf("--tools") + 1], "");
  assert.deepEqual(repeated(text, "--allowed-tools"), []);
});

test("qwenArgs: модель по умолчанию — Qwen, а не sonnet; текст задания не переводится", () => {
  const args = qwenArgs(job("worker", { prompt: "--verbose" }));
  assert.equal(args[args.indexOf("--model") + 1], QWEN_DEFAULT_MODEL);
  assert.equal(args[0], "-p");
  assert.equal(args[1], "--verbose", "текст задания — как есть");
  assert.ok(!args.slice(2).includes("--verbose"));
});

test("адаптер qwen: имя, продолжение сессии; без хода чата и рук MCP, без платного флага", () => {
  const a = createQwenAdapter({ bin: "/нет/qwen", env: {} });
  assert.equal(a.name, "qwen");
  assert.equal(a.resume, true);
  assert.equal(a.chatIsolation, false);
  assert.equal(a.mcp, false);
  assert.equal(a.paid, undefined);
  assert.equal(typeof a.boardHelp, "function");
});

test("parseLine отдаёт расход сообщения по id; нулевой расход и строки без id — нет", () => {
  const lines = STREAM.trim().split("\n");
  assert.equal(parseLine(lines[1]!).message, undefined, "кусок с нулями");
  assert.deepEqual(parseLine(lines[2]!).message, { id: "chatcmpl-1", usage: { input: 8303, output: 115, cache_read: 8192, cache_write: 0 } });
  const noId = JSON.stringify({ type: "assistant", message: { content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
  assert.equal(parseLine(noId).message, undefined);
});

test("withMessageUsage: пустой расход result — сумма сообщений; непустой (claude) не трогается", () => {
  const base = { type: "usage" as const, status: "ok", turns: 2, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };
  const messages = new Map([
    ["a", { input: 10, output: 2, cache_read: 5, cache_write: 1 }],
    ["b", { input: 20, output: 3, cache_read: 0, cache_write: 0 }],
  ]);
  assert.deepEqual(withMessageUsage(base, messages), { ...base, input: 30, output: 5, cache_read: 5, cache_write: 1 });
  const claude = { ...base, input: 11, output: 22 };
  assert.deepEqual(withMessageUsage(claude, messages), claude);
  assert.deepEqual(withMessageUsage(base, new Map()), base);
});

test("запуск qwen: ключи Qwen Code, расход из сообщений, отказы в правах, сессия", { skip: REAL_SKIP }, async () => {
  const j = job("worker", { model: "qwen3.8-flash" });
  const bin = path.join(j.cwd, "qwen");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const argsFile = path.join(j.cwd, "args");
  const streamFile = path.join(j.cwd, "stream.jsonl");
  fs.writeFileSync(streamFile, STREAM);
  const denied: unknown[] = [];
  const sessions: string[] = [];
  j.onDenials = (d) => denied.push(...d);
  j.onSession = (s) => sessions.push(s);
  const env = { ...process.env, STUB_ARGS: argsFile, STUB_STREAM: streamFile };
  const events: EngineEvent[] = [];
  for await (const e of createQwenAdapter({ bin, env }).run(j)) events.push(e);

  const end = events.at(-1)!;
  assert.equal(end.type, "end");
  assert.equal(end.type === "end" && end.exit_code, 0, JSON.stringify(end));
  const usage = events.find((e) => e.type === "usage");
  assert.ok(usage && usage.type === "usage");
  assert.equal(usage.input, 8303 + 8975);
  assert.equal(usage.output, 115 + 150);
  assert.equal(usage.cache_read, 8192 * 2);
  assert.equal(usage.status, "ok");
  assert.equal(usage.model, "qwen3.8-flash");
  assert.deepEqual(denied, [{ tool: "Bash", command: "touch b.txt" }]);
  assert.deepEqual(sessions, ["d0258e8d-a42d-4da7-9a20-aee00f79785b"]);
  assert.ok(events.some((e) => e.type === "step" && e.tool === "Read"));

  const args = fs.readFileSync(argsFile, "utf8").split("\n").slice(0, -1);
  assert.ok(!args.includes("--verbose") && !args.includes("--allowedTools"));
  assert.equal(args[args.indexOf("--model") + 1], "qwen3.8-flash");
  assert.ok(args.slice(args.indexOf("--allowed-tools") + 1).includes(permissionRule("npm test")));
});

test("запуск qwen без команды — «qwen не запустился», а не claude", async () => {
  const j = job();
  const events: EngineEvent[] = [];
  for await (const e of createQwenAdapter({ bin: path.join(j.cwd, "нет-такой-команды"), env: process.env }).run(j)) events.push(e);
  const end = events.at(-1)!;
  assert.equal(end.type, "end");
  assert.ok(end.type === "end" && end.exit_code !== 0);
  assert.match(end.type === "end" ? (end.error ?? "") : "", /^qwen /);
  assert.ok(!events.some((e) => e.type === "usage"), "не запустился — без usage");
});

test("запуск qwen: кредиты кончились — текст из errors строки result попадает в ошибку запуска", { skip: REAL_SKIP }, async () => {
  const j = job();
  const bin = path.join(j.cwd, "qwen");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const streamFile = path.join(j.cwd, "stream.jsonl");
  const said = "You've used up your weekly credits. Your credits are expected to reset in 3 days and 4 hours. Please try again after the reset.";
  fs.writeFileSync(
    streamFile,
    JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, total_cost_usd: 0, usage: zero, errors: [said] }) + "\n",
  );
  const env = { ...process.env, STUB_ARGS: path.join(j.cwd, "args"), STUB_STREAM: streamFile };
  const events: EngineEvent[] = [];
  for await (const e of createQwenAdapter({ bin, env }).run(j)) events.push(e);
  const end = events.at(-1)!;
  assert.equal(end.type, "end");
  assert.match(end.type === "end" ? (end.error ?? "") : "", /used up your weekly credits[\s\S]*reset in 3 days and 4 hours/);
});
