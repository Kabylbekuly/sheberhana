import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { boardScript } from "../src/engines/claude.ts";
import {
  AGY_MISSING,
  AgyStream,
  agyArgs,
  agyBoardHelp,
  agyNetworkFailure,
  agyPermissions,
  createAntigravityAdapter,
  parseAgyError,
  parseAgyUsage,
  toolText,
} from "../src/engines/antigravity.ts";
import { toolKey } from "../src/engines/tool-text.ts";
import type { EngineJob, EngineRole, EngineSession } from "../src/engines/types.ts";
import { start } from "../src/main.ts";
import { makeScenario } from "./helpers/scenario.ts";

// Заглушка agy: пишет аргументы (по строке) в файл и ведёт себя по STUB_MODE:
// stream — печатает заготовленный поток, stderr из STUB_STDERR и выходит с кодом STUB_CODE;
// fail — код 2 без вывода; sleep — ждёт в дочернем sleep; wait — шаг ждёт разрешения и процесс висит;
// board — зовёт скрипт доски; work — правит рабочую копию, коммитит и закрывает задачу через доску.
// `--version` печатает версию; при STUB_BROKEN — падает.
const STUB = `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  if [ -n "\${STUB_BROKEN:-}" ]; then echo "agy: broken install" >&2; exit 1; fi
  echo "1.5.18"; exit 0
fi
printf "%s\\n" "$@" > "$STUB_ARGS"
case "$STUB_MODE" in
  stream)
    cat "$STUB_STREAM"
    [ -n "\${STUB_STDERR:-}" ] && printf "%s\\n" "$STUB_STDERR" >&2
    exit "\${STUB_CODE:-0}" ;;
  fail) echo "Error: unknown flag --bogus" >&2; exit 2 ;;
  sleep) sleep 30 & echo $! > "$STUB_PID"; wait ;;
  wait)
    echo '{"event":"init","conversation_id":"c","init":{"model":"gemini-4-neon-low","permission_mode":"request-review"}}'
    echo '{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"WAITING","step_type":"run_command","tool_name":"run_command","tool_info":{"command":"rm -rf build"}}}'
    sleep 30 & echo $! > "$STUB_PID"; wait ;;
  board)
    echo "sheberhana=\${SHEBERHANA_SECRET:-нет} token=$SHEBER_BOARD_TOKEN"
    while IFS= read -r line; do
      eval "set -- $line"
      out="$("$STUB_SHEBER" "$@" 2>&1)"; echo "$1 rc=$? $out"
    done < "$STUB_CMDS"
    ;;
  work)
    dir=""; prev=""
    for a in "$@"; do [ "$prev" = "--add-dir" ] && [ -z "$dir" ] && dir="$a"; prev="$a"; done
    echo '{"event":"init","conversation_id":"c","init":{"model":"gemini-4-neon-high"}}'
    echo '{"event":"step_update","step_update":{"conversation_id":"c","step_index":0,"state":"DONE","step_type":"user_input"}}'
    echo '{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"RUNNING","step_type":"run_command","tool_name":"run_command","tool_info":{"command":"git commit"}}}'
    echo "$STUB_TASK" > "$STUB_TASK.txt"
    git add -A >/dev/null && git commit -qm "$STUB_TASK" >/dev/null
    for f in "$dir"/*.md; do
      perl -0pi -e 's/## Итог\\n<!--.*?-->/## Итог\\nсделано/s; s/- \\[ \\]/- [x]/g' "$f"
    done
    out="$("$dir/sheber" done "$STUB_TASK" 2>&1)"
    echo '{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"DONE","step_type":"run_command","tool_name":"run_command"}}'
    printf '{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","response":"%s","num_turns":2,"usage":{"input_tokens":1000,"output_tokens":50,"thinking_tokens":20,"cache_read_tokens":400,"total_tokens":1070}}}\\n' "$out"
    ;;
esac
`;

// живой вывод agy 1.5.18 (26.11.2026): ожидание разрешения и print timeout
const LIVE_TIMEOUT = [
  `{"event":"init","conversation_id":"52da5d66-5e10-469d-a7f0-e9a0c89739c1","init":{"model":"gemini-4-neon-low","cwd":"/tmp/agyprobe","tools":["ask_permission"],"permission_mode":"request-review"}}`,
  `{"event":"step_update","step_update":{"conversation_id":"52da5d66-5e10-469d-a7f0-e9a0c89739c1","step_index":0,"state":"DONE","step_type":"user_input"}}`,
  `{"event":"result","result":{"conversation_id":"52da5d66-5e10-469d-a7f0-e9a0c89739c1","status":"ERROR","response":"","error":"print timeout after 2m0s with the turn still in progress; the response is partial","duration_seconds":0,"num_turns":1,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"print_timeout"}}`,
].join("\n") + "\n";
const LIVE_STDERR = `AGY_ERROR: {"short_error":"print timeout after 2m0s","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}`;

interface Calls {
  list: string[];
}

function fakeSession(calls: Calls): EngineSession {
  const ok = (what: string) => {
    calls.list.push(what);
    return Promise.resolve({ ok: true, message: `сделано: ${what}` });
  };
  return {
    note: (t) => ok(`note ${t}`),
    hold: (r) => ok(`hold ${r}`),
    done: () => ok("done"),
    approve: (t) => ok(`approve ${t ?? ""}`),
    reject: (t) => ok(`reject ${t}`),
  };
}

interface Env {
  root: string;
  bin: string;
  job: EngineJob;
  calls: Calls;
  ac: AbortController;
  args(): string[];
  file(name: string): string;
}

function writeStub(root: string): string {
  const bin = path.join(root, "agy");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  return bin;
}

function setup(role: EngineRole = "worker"): Env {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agy-"));
  const bin = writeStub(root);
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const calls: Calls = { list: [] };
  const ac = new AbortController();
  const job: EngineJob = {
    role,
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "задание",
    maxTurns: 42,
    mainBranch: "main",
    allowedCommands: ["npm test", "npm run typecheck"],
    session: fakeSession(calls),
    signal: ac.signal,
  };
  return {
    root,
    bin,
    job,
    calls,
    ac,
    args: () => fs.readFileSync(path.join(root, "args"), "utf8").split("\n").slice(0, -1),
    file: (name) => path.join(root, name),
  };
}

function stubEnv(e: Env, mode: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, STUB_MODE: mode, STUB_ARGS: e.file("args"), ...extra };
}

function streamEnv(e: Env, lines: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  fs.writeFileSync(e.file("stream"), lines);
  return stubEnv(e, "stream", { STUB_STREAM: e.file("stream"), ...extra });
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

function checkContract(events: EngineEvent[]): void {
  assert.equal(events.filter((e) => e.type === "end").length, 1, "ровно одно end");
  assert.equal(events.at(-1)!.type, "end", "end последним");
  assert.ok(events.filter((e) => e.type === "usage").length <= 1, "usage не больше одного");
}

const after = (a: string[], flag: string) => a[a.indexOf(flag) + 1];
const settings = (a: string[]) => JSON.parse(after(a, "--settings")!) as { permissions: { allow: string[] } };
const endOf = (events: EngineEvent[]) => events.at(-1) as Extract<EngineEvent, { type: "end" }>;

test("аргументы исполнителя: -p, stream-json, --model, accept-edits, папка задачи, разрешены git, доска и команды", async () => {
  const e = setup("worker");
  e.job.model = "gemini-4-neon-high";
  e.job.kbDir = path.join(e.root, "kb");
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env: streamEnv(e, "") }).run(e.job));
  checkContract(events);
  const a = e.args();
  assert.deepEqual(a, agyArgs(e.job));
  assert.deepEqual(a.slice(0, 4), ["-p", "задание", "--output-format", "stream-json"]);
  assert.equal(after(a, "--model"), "gemini-4-neon-high");
  assert.equal(after(a, "--mode"), "accept-edits");
  assert.equal(after(a, "--add-dir"), path.dirname(boardScript(e.job)));
  assert.ok(a.includes(e.job.kbDir));
  const sheber = boardScript(e.job);
  assert.ok(!("permission" in settings(a)), "ключ permission (без s) agy не принимает");
  assert.deepEqual(settings(a).permissions.allow, [
    "command(git)",
    `command(${sheber})`,
    "command(npm test)",
    "command(npm run typecheck)",
    `write_file(${path.dirname(sheber)})`,
    `read_file(${path.dirname(sheber)})`,
    `read_file(${e.job.kbDir})`,
  ]);
  assert.ok(!a.some((x) => /dangerously|skip-permissions/.test(x)), "без --dangerously-skip-permissions");
  assert.ok(!a.includes("--print-timeout"), "своя остановка вместо print-timeout");
  assert.ok(fs.statSync(sheber).mode & 0o100, "скрипт доски исполняемый");
  // без result — ошибка, а не тихий успех
  assert.match(endOf(events).error ?? "", /result/);
});

test("аргументы проверяющего и lead: режим по умолчанию, только чтение, git log/diff/show/status и доска", () => {
  for (const role of ["reviewer", "lead"] as const) {
    const e = setup(role);
    const a = agyArgs(e.job);
    assert.ok(!a.includes("--mode"), role);
    assert.ok(!a.includes("--model"), `${role}: без --model при пустой модели`);
    assert.ok(!a.some((x) => /dangerously|skip-permissions/.test(x)), role);
    const allow = settings(a).permissions.allow;
    assert.ok(!allow.includes("command(git)"), `${role}: не весь git`);
    assert.ok(!allow.some((x) => x.startsWith("command(npm")), `${role}: без команд проекта`);
    for (const g of ["git log", "git diff", "git show", "git status"]) assert.ok(allow.includes(`command(${g})`), `${role}: ${g}`);
    assert.ok(allow.includes(`command(${boardScript(e.job)})`), role);
    if (role === "reviewer") assert.ok(!allow.some((x) => x.startsWith("write_file(")), "проверяющий ничего не пишет");
  }
  const lead = setup("lead");
  lead.job.outDir = path.join(lead.root, "plan");
  const allow = agyPermissions(lead.job).allow;
  assert.ok(allow.includes(`write_file(${lead.job.outDir})`));
  assert.ok(allow.includes(`write_file(${lead.job.taskFile})`));
  assert.ok(agyArgs(lead.job).includes(lead.job.outDir));
});

test("удачный запуск: модель шагом, инструменты, текст ответа, расход с размышлениями, end 0", async () => {
  const e = setup();
  e.job.model = "gemini-4-neon-high";
  const lines = [
    `{"event":"init","conversation_id":"c","init":{"model":"gemini-4-neon-high","permission_mode":"accept-edits"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c","step_index":0,"state":"DONE","step_type":"user_input"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"RUNNING","step_type":"run_command","tool_name":"run_command","tool_info":{"command":"npm test"}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"DONE","step_type":"run_command","tool_name":"run_command","tool_info":{"command":"npm test"}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c","step_index":2,"state":"CORTEX_STEP_STATUS_DONE","step_type":"code_action","tool_name":"write_to_file","tool_info":{"target_file":"/w/a.ts"}}}`,
    "это не JSON",
    `{"event":"something_new","x":1}`,
    `{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","response":"Готово.","num_turns":3,"usage":{"input_tokens":31902,"output_tokens":45,"thinking_tokens":100,"cache_read_tokens":15232,"total_tokens":32047},"finished_reason":""}}`,
  ].join("\n") + "\n";
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env: streamEnv(e, lines) }).run(e.job));
  checkContract(events);
  assert.deepEqual(events, [
    { type: "step", tool: "init", text: "модель gemini-4-neon-high" },
    { type: "step", tool: "run_command", text: "npm test" },
    { type: "step", tool: "write_to_file", text: "/w/a.ts" },
    { type: "text", text: "это не JSON" },
    { type: "text", text: "Готово." },
    {
      type: "usage",
      status: "ok",
      turns: 3,
      input: 31902 - 15232, // total = in + out + think → кэш внутри входа
      output: 45 + 100,
      cache_read: 15232,
      cache_write: 0,
      cost_usd: 0,
      model: "gemini-4-neon-high",
    },
    { type: "end", exit_code: 0 },
  ]);
});

test("расход: кэш и размышления раскладываются по сумме с total_tokens", () => {
  const u = (x: Record<string, number>) => {
    const r = parseAgyUsage(x);
    return [r.input, r.output, r.cache_read];
  };
  // кэш отдельно от входа
  assert.deepEqual(u({ input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 155 }), [100, 15, 40]);
  // кэш внутри входа
  assert.deepEqual(u({ input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 115 }), [60, 15, 40]);
  // размышления внутри выхода, кэш отдельно
  assert.deepEqual(u({ input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 150 }), [100, 10, 40]);
  // всё внутри
  assert.deepEqual(u({ input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 110 }), [60, 10, 40]);
  // без total — как у Gemini API
  assert.deepEqual(u({ input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 40 }), [60, 15, 40]);
});

test("ошибка в result: end с ошибкой из result.error, код ≠ 0 даже при коде 0, расход со статусом error", async () => {
  const e = setup();
  const lines = [
    `{"event":"init","conversation_id":"c","init":{"model":"gemini-4-neon-high"}}`,
    `{"event":"result","result":{"conversation_id":"c","status":"ERROR","response":"частично","error":"You have exhausted your quota on this model.","num_turns":1,"usage":{"input_tokens":10,"output_tokens":1,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":11},"finished_reason":"error"}}`,
  ].join("\n") + "\n";
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env: streamEnv(e, lines) }).run(e.job));
  checkContract(events);
  const u = events.find((x) => x.type === "usage");
  assert.equal(u?.type === "usage" && u.status, "error");
  assert.ok(events.some((x) => x.type === "text" && x.text === "частично"));
  const end = endOf(events);
  assert.equal(end.exit_code, 1);
  assert.equal(end.error, "You have exhausted your quota on this model.");
});

test("таймаут ожидания разрешения (живой вывод): понятная ошибка «модель ждала разрешения», код 3", async () => {
  const e = setup();
  const env = streamEnv(e, LIVE_TIMEOUT, { STUB_STDERR: LIVE_STDERR, STUB_CODE: "3" });
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env }).run(e.job));
  checkContract(events);
  const end = endOf(events);
  assert.equal(end.exit_code, 3);
  assert.match(end.error ?? "", /^модель ждала разрешения на действие/);
  assert.match(end.error ?? "", /print timeout after 2m0s/);
  const u = events.find((x) => x.type === "usage");
  assert.equal(u?.type === "usage" && u.status, "error");
  assert.deepEqual(parseAgyError(LIVE_STDERR), { short_error: "print timeout after 2m0s", status: "DEADLINE_EXCEEDED", reason: "print_timeout" });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
}

test("шаг завис в WAITING: своя остановка через waitMs, ошибка называет инструмент, группа убита", async () => {
  const e = setup();
  const pidFile = e.file("pid");
  const ad = createAntigravityAdapter({ bin: e.bin, env: stubEnv(e, "wait", { STUB_PID: pidFile }), waitMs: 300 });
  const events = await collect(ad.run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  assert.deepEqual(events.slice(0, 2), [
    { type: "step", tool: "init", text: "модель gemini-4-neon-low" },
    { type: "step", tool: "run_command", text: "rm -rf build" },
  ]);
  const end = endOf(events);
  assert.equal(end.exit_code, 1);
  assert.match(end.error ?? "", /^модель ждала разрешения на run_command «rm -rf build»/);
  assert.ok(await gone(Number(fs.readFileSync(pidFile, "utf8").trim())), "дочерний sleep убит вместе с группой");
});

test("WAITING, после которого шаг пошёл дальше, — не остановка", () => {
  const s = new AgyStream();
  s.line(`{"event":"step_update","step_update":{"step_index":1,"state":"WAITING","tool_name":"run_command"}}`);
  assert.equal(s.waiting, "run_command");
  s.line(`{"event":"step_update","step_update":{"step_index":1,"state":"RUNNING","tool_name":"run_command"}}`);
  assert.equal(s.waiting, "");
});

const step = (i: number, state: string, info?: unknown, tool = "run_command") =>
  JSON.stringify({ event: "step_update", step_update: { step_index: i, state, step_type: tool, tool_name: tool, ...(info === undefined ? {} : { tool_info: info }) } });

test("шаг с поздним tool_info: показывается один раз с командой; шаг без текста — один раз на DONE", () => {
  const s = new AgyStream();
  assert.deepEqual(s.line(step(1, "PENDING")), [], "без tool_info шаг ещё не показан");
  assert.deepEqual(s.line(step(1, "RUNNING", { command: "npm test" })), [{ type: "step", tool: "run_command", text: "npm test" }]);
  assert.deepEqual(s.line(step(1, "DONE", { command: "npm test" })), [], "повторного показа нет");
  assert.deepEqual(s.line(step(2, "RUNNING", {}, "list_dir")), []);
  assert.deepEqual(s.line(step(2, "DONE", undefined, "list_dir")), [{ type: "step", tool: "list_dir", text: "" }]);
  assert.deepEqual(s.line(step(2, "DONE", undefined, "list_dir")), []);
  assert.deepEqual(s.line(step(3, "ERROR", undefined, "edit_file")), [{ type: "step", tool: "edit_file", text: "" }], "шаг с ошибкой тоже конец");
  assert.equal(s.steps, 3);
});

test("toolText: вложенные аргументы, JSON-строка, первая строка объекта", () => {
  assert.equal(toolText({ arguments: { file_path: "/w/a.ts" } }), "/w/a.ts");
  assert.equal(toolText({ name: "read_file", args: { file_path: "/w/b.ts" } }), "/w/b.ts", "известный ключ во вложенном важнее первой строки");
  assert.equal(toolText({ input: JSON.stringify({ command: "npm run typecheck" }) }), "npm run typecheck");
  assert.equal(toolText({ parameters: { query: "agyEnd" } }), "agyEnd");
  assert.equal(toolText(JSON.stringify({ target_file: "/w/c.ts" })), "/w/c.ts");
  assert.equal(toolText({ CommandLine: "git status", Cwd: "/w" }), "git status", "иначе первое строковое значение");
  assert.equal(toolText({ command: ["npm", "test"] }), "npm test");
  assert.equal(toolText("{не json"), "{не json");
  assert.equal(toolText({ n: 1, args: {} }), "");
});

test("число ходов: большее из num_turns и числа показанных шагов", async () => {
  const result = (turns: number) =>
    `{"event":"result","result":{"status":"SUCCESS","response":"ok","num_turns":${turns},"usage":{"input_tokens":5,"output_tokens":1}}}`;
  const steps = [step(1, "PENDING"), step(1, "RUNNING", { command: "npm test" }), step(2, "DONE", { arguments: { file_path: "/w/a.ts" } }, "read_file"),
    step(3, "DONE", { path: "/w" }, "list_dir")];
  for (const [turns, want] of [[1, 3], [7, 7]] as const) {
    const e = setup();
    const events = await collect(createAntigravityAdapter({ bin: e.bin, env: streamEnv(e, [...steps, result(turns)].join("\n") + "\n") }).run(e.job));
    checkContract(events);
    assert.deepEqual(events.filter((x) => x.type === "step").map((x) => x.type === "step" && x.text), ["npm test", "/w/a.ts", "/w"]);
    const u = events.find((x) => x.type === "usage");
    assert.equal(u?.type === "usage" && u.turns, want, `num_turns ${turns}`);
  }
});

// run 1379 (02.12.2026): agy упал на проверке доступа до первого шага
const ELIGIBILITY = `Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`;
const netResult = (error: string) =>
  `{"event":"result","result":{"status":"ERROR","response":"","error":${JSON.stringify(error)},"num_turns":1,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}}`;

test("сетевой сбой до первого шага: end с текстом ошибки и без usage — сервис повторит на другом движке", async () => {
  for (const [lines, stderr] of [
    [netResult(ELIGIBILITY), ""],
    [netResult("request failed"), "read tcp 10.0.0.2:5555->1.2.3.4:443: read: connection reset by peer"],
    [netResult("There was a network issue connecting to the server"), ""],
  ] as const) {
    const e = setup();
    const env = streamEnv(e, lines + "\n", { STUB_CODE: "1", STUB_STDERR: stderr });
    const events = await collect(createAntigravityAdapter({ bin: e.bin, env }).run(e.job));
    checkContract(events);
    assert.ok(!events.some((x) => x.type === "usage"), lines);
    assert.equal(endOf(events).exit_code, 1);
    assert.equal(endOf(events).error, JSON.parse(lines).result.error, "текст ошибки как есть — по нему счёт надёжности");
  }
});

test("сетевая ошибка после шага или ответа модели — обычный сбой с расходом", async () => {
  for (const before of [step(1, "DONE", { command: "npm test" }), `{"event":"message","message":{"text":"Next, I will…"}}`]) {
    const e = setup();
    const env = streamEnv(e, [before, netResult(ELIGIBILITY)].join("\n") + "\n", { STUB_CODE: "1" });
    const events = await collect(createAntigravityAdapter({ bin: e.bin, env }).run(e.job));
    checkContract(events);
    const u = events.find((x) => x.type === "usage");
    assert.equal(u?.type === "usage" && u.status, "error", before);
  }
  // код 0 при result SUCCESS: слово network в ответе ничего не значит
  const s = new AgyStream();
  assert.equal(agyNetworkFailure(s, { type: "end", exit_code: 0 }, "network"), false);
  assert.equal(agyNetworkFailure(s, { type: "end", exit_code: 1, error: "You have exhausted your quota" }, ""), false);
});

test("процесс упал с кодом 2: end 2 без usage, ошибка из stderr", async () => {
  const e = setup();
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env: stubEnv(e, "fail") }).run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  const end = endOf(events);
  assert.equal(end.exit_code, 2);
  assert.match(end.error ?? "", /unknown flag --bogus/);
});

test("probe: версия 1.5.18; сломанный CLI и нет команды — installed false; запуск без команды — end ≠ 0", async () => {
  const e = setup();
  assert.deepEqual(await createAntigravityAdapter({ bin: e.bin, env: stubEnv(e, "") }).probe!(), {
    installed: true,
    version: "1.5.18",
  });
  const broken = await createAntigravityAdapter({ bin: e.bin, env: stubEnv(e, "", { STUB_BROKEN: "1" }) }).probe!();
  assert.deepEqual(broken, { installed: false, message: AGY_MISSING });
  const missing = createAntigravityAdapter({ bin: e.file("нет-такой"), env: stubEnv(e, "") });
  assert.deepEqual(await missing.probe!(), { installed: false, message: AGY_MISSING });
  const events = await collect(missing.run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  const end = endOf(events);
  assert.ok(end.exit_code !== 0 && end.exit_code !== null);
});

test("отмена во время sleep: end остановлен, вся группа убита", async () => {
  const e = setup();
  const pidFile = e.file("pid");
  const it = createAntigravityAdapter({ bin: e.bin, env: stubEnv(e, "sleep", { STUB_PID: pidFile }) }).run(e.job);
  const waiter = setInterval(() => {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim()) e.ac.abort();
  }, 20);
  const events = await collect(it);
  clearInterval(waiter);
  checkContract(events);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: null, error: "остановлен" });
  assert.ok(await gone(Number(fs.readFileSync(pidFile, "utf8").trim())), "дочерний sleep убит вместе с группой");
});

test("доска: исполнитель закрывает свою задачу; SHEBERHANA_* не попадают в процесс, токен доски скрыт", async () => {
  const e = setup("worker");
  fs.writeFileSync(e.file("cmds"), [`note SPR-1-X-A w1 "шаг"`, `done SPR-1-X-A`, `approve SPR-1-X-A w1`].join("\n") + "\n");
  const env = stubEnv(e, "board", { STUB_CMDS: e.file("cmds"), STUB_SHEBER: boardScript(e.job), SHEBERHANA_SECRET: "секрет" });
  const events = await collect(createAntigravityAdapter({ bin: e.bin, env }).run(e.job));
  checkContract(events);
  const texts = events.flatMap((x) => (x.type === "text" ? [x.text] : []));
  assert.equal(texts[0], "sheberhana=нет token=***");
  assert.deepEqual(e.calls.list, ["note шаг", "done"]);
  assert.match(texts[3]!, /^approve rc=1 .*не выносит решение/);
  assert.ok(!e.args().some((a) => /^[0-9a-f]{48}$/.test(a)), "токен доски не в аргументах");
});

test("boardHelp описывает скрипт доски по роли", () => {
  const w = setup("worker");
  assert.ok(createAntigravityAdapter({ bin: w.bin }).boardHelp!(w.job).includes(`${boardScript(w.job)} done SPR-1-X-A`));
  const r = setup("reviewer");
  const rh = createAntigravityAdapter({ bin: r.bin }).boardHelp!(r.job);
  assert.ok(rh.includes(`${boardScript(r.job)} approve SPR-1-X-A w1`));
  assert.ok(!rh.includes(" done "));
});

test("boardHelp исполнителя: наказ не заканчивать ход без done или hold", () => {
  const w = setup("worker");
  const sheber = boardScript(w.job);
  const h = agyBoardHelp(w.job);
  assert.ok(h.includes("ответ без вызова инструмента завершает запуск"), h);
  assert.ok(h.includes(`не заканчивай ход словами „дальше я…“ — делай следующий шаг сразу; закончил — вызови ${sheber} done SPR-1-X-A, не можешь — ${sheber} hold SPR-1-X-A "причина".`), h);
  assert.ok(!agyBoardHelp(setup("reviewer").job).includes("завершает запуск"), "проверяющему наказ не нужен");
});

test("задача на agy с сетевым сбоем до первого шага: сбой запуска движка, а не выход без закрытия", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agy-net-"));
  const bin = writeStub(root);
  fs.writeFileSync(path.join(root, "stream"), netResult(ELIGIBILITY) + "\n");
  const id = "SPR-1-A-NET";
  const antigravity = createAntigravityAdapter({
    bin,
    env: { ...process.env, STUB_MODE: "stream", STUB_ARGS: path.join(root, "args"), STUB_STREAM: path.join(root, "stream"), STUB_CODE: "1" },
  });
  const s = await makeScenario({ engines: { antigravity } });
  try {
    const agent = await s.api("POST", "/api/agents", { name: "neon", role: "worker", engine: "antigravity", model: "gemini-4-neon-high" });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    await s.mk(id, `${id}.txt`);
    const run = await s.api("POST", "runners/agent", { agent_id: agent.body.id });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    await s.waitIdle();
    const t = await s.task(id);
    const log = JSON.stringify(t.events);
    assert.match(log, /движок antigravity не запустился \(код 1\): Eligibility check failed/, log);
    assert.ok(!log.includes("neon завершился, не закрыв задачу"), log);
  } finally {
    await s.close();
  }
});

test("задача на поддельном agy: взял → закрыл с расходом; /api/engines видит antigravity 1.5.18", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-agy-e2e-"));
  const bin = writeStub(root);
  const id = "SPR-1-A-ONE";
  const antigravity = createAntigravityAdapter({
    bin,
    env: { ...process.env, STUB_MODE: "work", STUB_ARGS: path.join(root, "args"), STUB_TASK: id },
  });
  const s = await makeScenario({ engines: { antigravity } });
  try {
    const engines = await s.api("GET", "/api/engines");
    const info = engines.body.find((x: { name: string }) => x.name === "antigravity");
    assert.deepEqual(info, { name: "antigravity", installed: true, version: "1.5.18" });

    const agent = await s.api("POST", "/api/agents", { name: "neon", role: "worker", engine: "antigravity", model: "gemini-4-neon-high" });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    await s.mk(id, `${id}.txt`);
    const run = await s.api("POST", "runners/agent", { agent_id: agent.body.id });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    await s.waitIdle();
    const t = await s.task(id);
    assert.equal(t.owner, "neon");
    assert.ok(["review", "done"].includes(t.status), `${t.status}: ${JSON.stringify(t.events)}`);
    assert.equal(t.tokens, 600 + 70 + 400);
    const args = fs.readFileSync(path.join(root, "args"), "utf8").split("\n");
    assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon-high");
  } finally {
    await s.close();
  }
});

test("сервис стартует с движком antigravity", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-home-"));
  const { app, url } = await start({ port: 0, home });
  try {
    const token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
    const res = await fetch(`${url}/api/engines`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { name: string }[];
    assert.ok(body.map((x) => x.name).includes("antigravity"));
  } finally {
    await app.close();
  }
});

test("toolKey: все аргументы по алфавиту — чтение одного файла разными строками не повтор; длинные — хеш", () => {
  const a = toolKey({ path: "/w/pool.ts", start_line: 1, end_line: 100 }, "/w/pool.ts");
  const b = toolKey({ path: "/w/pool.ts", start_line: 101, end_line: 200 }, "/w/pool.ts");
  assert.ok(a && b && a !== b);
  assert.equal(toolKey({ end_line: 100, start_line: 1, path: "/w/pool.ts" }, "/w/pool.ts"), a, "порядок ключей не важен");
  assert.equal(toolKey(JSON.stringify({ path: "/w/pool.ts", start_line: 1, end_line: 100 }), "/w/pool.ts"), a, "JSON-строкой — так же");
  assert.equal(a, '/w/pool.ts {"end_line":100,"start_line":1}');
  assert.equal(toolKey({ command: "ls" }, "ls"), undefined, "кроме текста шага ничего — сравнение по тексту, как раньше");
  const long = toolKey({ path: "/w/a.ts", content: "x".repeat(1000) }, "/w/a.ts")!;
  assert.match(long, /^\/w\/a\.ts #[0-9a-f]{12}$/);
  assert.notEqual(long, toolKey({ path: "/w/a.ts", content: "y".repeat(1000) }, "/w/a.ts"));
  assert.equal(toolKey("просто текст", "просто текст"), undefined);
  assert.equal(toolKey(undefined, ""), undefined);
});

test("шаг agy: подпись key со всеми аргументами — разные строки одного файла дают разные key", () => {
  const s = new AgyStream();
  const step = (idx: number, info: Record<string, unknown>) =>
    s.line(JSON.stringify({ event: "step_update", step_update: { step_index: idx, state: "DONE", tool_name: "read_file", tool_info: info } }));
  const [one] = step(1, { path: "/w/pool.ts", start_line: 1, end_line: 50 });
  const [two] = step(2, { path: "/w/pool.ts", start_line: 51, end_line: 100 });
  assert.equal(one?.type, "step");
  assert.equal(two?.type, "step");
  if (one?.type !== "step" || two?.type !== "step") return;
  assert.equal(one.text, "/w/pool.ts");
  assert.notEqual(one.key, two.key);
});
