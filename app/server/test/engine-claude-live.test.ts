import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { claudeLiveArgs, claudeLiveEnv, claudeUserLine, createClaudeAdapter } from "../src/engines/claude.ts";
import type { EngineJob, EngineSession, LiveInput } from "../src/engines/types.ts";

// Живой режим claude (окно «Терминал»): запрос и сообщения владельца — строками stream-json в stdin, процесс жив между
// ходами и ждёт, пока живая сессия не скажет «хватит» (idle → null). Заглушка claude читает stdin построчно: на каждую
// строку пишет её в файл и отвечает ходом с result; выходит только по концу ввода.

const STUB = `#!/usr/bin/env bash
printf "%s\\n" "$@" > "$STUB_ARGS"
n=0
while IFS= read -r line; do
  n=$((n+1))
  printf "%s\\n" "$line" >> "$STUB_IN"
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"sess-live"}'
  printf '{"type":"assistant","message":{"content":[{"type":"text","text":"ход %s"}]}}\\n' "$n"
  printf '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"total_cost_usd":0.%s,"result":"ok","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0},"modelUsage":{"claude-sonnet":{}}}\\n' "$n"
done
echo "stdin закрыт после $n" >&2
`;

const ok = () => Promise.resolve({ ok: true, message: "" });
const session: EngineSession = { note: ok, hold: ok, done: ok, approve: ok, reject: ok };

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-claude-live-"));
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const job: EngineJob = {
    role: "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "ЗАДАНИЕ",
    maxTurns: 10,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal: new AbortController().signal,
  };
  const env = { ...process.env, STUB_ARGS: path.join(root, "args"), STUB_IN: path.join(root, "in") };
  return {
    root,
    bin,
    job,
    env,
    args: () => fs.readFileSync(path.join(root, "args"), "utf8").split("\n").slice(0, -1),
    input: () => fs.readFileSync(path.join(root, "in"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

test("claudeLiveArgs: запрос уходит из -p, добавлен --input-format stream-json", () => {
  const r = claudeLiveArgs(["-p", "ЗАДАНИЕ", "--model", "sonnet", "--resume", "s1"]);
  assert.equal(r.prompt, "ЗАДАНИЕ");
  assert.deepEqual(r.args, ["-p", "--model", "sonnet", "--resume", "s1", "--input-format", "stream-json"]);
  assert.deepEqual(JSON.parse(claudeUserLine("привет")), { type: "user", message: { role: "user", content: "привет" }, parent_tool_use_id: null });
  assert.equal(JSON.parse(claudeUserLine("стоп", true)).priority, "now");
  assert.ok(claudeUserLine("a").endsWith("\n"));
});

test("живой режим: процесс жив после хода, ответ владельца уходит в stdin, ввод закрыт по idle → null", async () => {
  const e = setup();
  claudeLiveEnv.settleMs = 30;
  const asked: number[] = [];
  const answers = ["ОТВЕТ ВЛАДЕЛЬЦА", null];
  const live: LiveInput = {
    attach: () => () => {},
    idle: async () => {
      asked.push(Date.now());
      // процесс ждёт ответа: между ходами он жив (заглушка выходит только по концу ввода)
      await new Promise((r) => setTimeout(r, 100));
      return answers.shift() ?? null;
    },
  };
  const events = await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run({ ...e.job, live }));
  const args = e.args();
  assert.ok(!args.includes("ЗАДАНИЕ"), "запрос не в аргументах");
  assert.deepEqual(args.slice(args.indexOf("--input-format"), args.indexOf("--input-format") + 2), ["--input-format", "stream-json"]);
  const input = e.input();
  assert.deepEqual(input.map((m) => m.message.content), ["ЗАДАНИЕ", "ОТВЕТ ВЛАДЕЛЬЦА"], "задание и ответ — в stdin одного процесса");
  assert.equal(asked.length, 2, "после каждого хода сессию спросили, что дальше");
  const texts = events.filter((x) => x.type === "text").map((x) => (x as { text: string }).text);
  assert.deepEqual(texts, ["ход 1", "ход 2"]);
  const usage = events.find((x) => x.type === "usage") as Extract<EngineEvent, { type: "usage" }>;
  assert.equal(usage.input, 20, "токены ходов сложены");
  assert.equal(usage.turns, 4);
  assert.equal(usage.cost_usd, 0.2, "цена — нарастающим итогом из последнего result");
  const end = events.at(-1) as Extract<EngineEvent, { type: "end" }>;
  assert.equal(end.type, "end");
  assert.equal(end.exit_code, 0);
  assert.equal(events.filter((x) => x.type === "end").length, 1);
});

test("живой режим: сообщение владельца посреди хода пишется в stdin сразу (attach), «Остановить» — priority now", async () => {
  const e = setup();
  claudeLiveEnv.settleMs = 30;
  let write: ((t: string, o?: { now?: boolean }) => void) | null = null;
  const live: LiveInput = {
    attach: (w) => {
      write = w;
      // владелец пишет, пока идёт первый ход
      w("стоп, делай иначе");
      w("СТОП", { now: true });
      return () => {
        write = null;
      };
    },
    idle: async () => null,
  };
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run({ ...e.job, live }));
  const input = e.input();
  assert.deepEqual(input.map((m) => m.message.content), ["ЗАДАНИЕ", "стоп, делай иначе", "СТОП"]);
  assert.equal(input[2].priority, "now");
  assert.equal(write, null, "после конца ввода сессия отписана");
});

test("без живой сессии — прежний запуск: запрос аргументом -p, stdin не читается", async () => {
  const e = setup();
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run(e.job));
  const args = e.args();
  assert.equal(args[args.indexOf("-p") + 1], "ЗАДАНИЕ");
  assert.ok(!args.includes("--input-format"));
  assert.ok(!fs.existsSync(path.join(e.root, "in")), "stdin пуст: заглушка не получила ни строки");
});

test("линза и qwen (liveInput: false) живой ввод не берут", async () => {
  const e = setup();
  const live: LiveInput = { attach: () => () => {}, idle: async () => null };
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env, liveInput: false }).run({ ...e.job, live }));
  assert.ok(!e.args().includes("--input-format"));
  await collect(createClaudeAdapter({ bin: e.bin, env: e.env }).run({ ...e.job, live, role: "reviewer", readOnly: true }));
  assert.ok(!e.args().includes("--input-format"));
});
