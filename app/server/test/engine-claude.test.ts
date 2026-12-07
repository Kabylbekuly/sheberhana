import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { EngineEventSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { killGroup } from "../src/engines/board-server.ts";
import { boardScript, claudeArgs, createClaudeAdapter, parseLine, parseResult } from "../src/engines/claude.ts";
import type { EngineJob, EngineRole, EngineSession } from "../src/engines/types.ts";
import { start } from "../src/main.ts";

// Заглушка claude, как в разделе 6 tests/run.sh: пишет аргументы в файл (по строке на аргумент)
// и ведёт себя по STUB_MODE: stream — печатает заготовленный поток, fail — код 1 без result,
// sleep — ждёт в дочернем sleep, board — зовёт скрипт доски.
const STUB = `#!/usr/bin/env bash
printf "%s\\n" "$@" > "$STUB_ARGS"
case "$STUB_MODE" in
  stream) cat "$STUB_STREAM" ;;
  fail) echo "не вошли: нужен /login" >&2; exit 1 ;;
  sleep) sleep 30 & echo $! > "$STUB_PID"; wait ;;
  board)
    echo "sheberhana=\${SHEBERHANA_SECRET:-нет} token=$SHEBER_BOARD_TOKEN"
    while IFS= read -r line; do
      eval "set -- $line"
      out="$("$STUB_SHEBER" "$@" 2>&1)"; echo "$1 rc=$? $out"
    done < "$STUB_CMDS"
    ;;
esac
`;

const STREAM = [
  JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet" }),
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "Читаю задачу" }, { type: "tool_use", name: "Read", input: { file_path: "/t/a.md" } }] },
  }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "git status" } }] } }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "x".repeat(300) } }] } }),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
  "это не JSON",
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 7,
    total_cost_usd: 0.1234,
    result: "Готово",
    usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 333, cache_creation_input_tokens: 44 },
    modelUsage: { "claude-sonnet-4": {}, "claude-haiku": {} },
    permission_denials: [{ tool_name: "Bash", tool_input: { command: "rm -rf x" } }, { tool_name: "WebFetch", tool_input: {} }],
  }),
].join("\n") + "\n";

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

function setup(role: EngineRole = "worker", allowedCommands: string[] = []): Env {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-claude-"));
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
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
    allowedCommands,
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

async function collect(it: AsyncIterable<EngineEvent>, onEvent?: (e: EngineEvent) => void): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) {
    out.push(e);
    onEvent?.(e);
  }
  return out;
}

function checkContract(events: EngineEvent[]): void {
  assert.equal(events.filter((e) => e.type === "end").length, 1, "ровно одно end");
  assert.equal(events.at(-1)!.type, "end", "end последним");
  assert.ok(events.filter((e) => e.type === "usage").length <= 1, "usage не больше одного");
}

/** Аргументы после --allowedTools. */
function allowed(args: string[]): string[] {
  return args.slice(args.indexOf("--allowedTools") + 1);
}

test("аргументы исполнителя — как kit/engines/claude.sh, вывод потоковый", async () => {
  const e = setup("worker", ["flutter gen-l10n"]);
  e.job.model = "opus";
  const events = await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "") }).run(e.job));
  checkContract(events);
  const a = e.args();
  const sheber = boardScript(e.job);
  assert.equal(sheber, path.join(e.root, ".tasks", "sheber"));
  assert.deepEqual(a, claudeArgs(e.job));
  assert.deepEqual(a.slice(0, 6), ["-p", "задание", "--model", "opus", "--permission-mode", "acceptEdits"]);
  assert.equal(a[a.indexOf("--add-dir") + 1], path.join(e.root, ".tasks"));
  assert.equal(a[a.indexOf("--max-turns") + 1], "42");
  assert.equal(a[a.indexOf("--output-format") + 1], "stream-json");
  assert.ok(a.includes("--verbose") && a.includes("--strict-mcp-config"));
  assert.equal(a[a.indexOf("--setting-sources") + 1], "project,local");
  assert.deepEqual(a.slice(a.indexOf("--tools") + 1, a.indexOf("--tools") + 7), ["Read", "Edit", "Write", "Glob", "Grep", "Bash"]);
  assert.deepEqual(allowed(a), ["Read", "Edit", "Write", "Glob", "Grep", "Bash(git:*)", `Bash(${sheber}:*)`, "Bash(flutter gen-l10n:*)"]);
  // скрипт доски положен рядом с файлом задачи и исполняемый
  assert.ok(fs.statSync(sheber).mode & 0o100);
});

test("аргументы проверяющего: default, без Edit/Write/git:*, есть git diff и доска", async () => {
  const e = setup("reviewer", ["flutter gen-l10n"]);
  await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "") }).run(e.job));
  const a = e.args();
  assert.ok(a.includes("default") && !a.includes("acceptEdits"));
  assert.equal(a[a.indexOf("--model") + 1], "sonnet");
  const al = allowed(a);
  for (const bad of ["Edit", "Write", "Bash(git:*)", "Bash(flutter gen-l10n:*)"]) assert.ok(!al.includes(bad), bad);
  assert.ok(al.includes("Bash(git diff:*)"));
  assert.ok(al.includes(`Bash(${boardScript(e.job)}:*)`));
});

/** Значения всех пар --add-dir по порядку. */
function addDirs(args: string[]): string[] {
  return args.flatMap((x, i) => (x === "--add-dir" ? [args[i + 1]!] : []));
}

/** Задание lead без задачи — как проверка связи и планирование. */
function leadJob(e: Env, outDir?: string): EngineJob {
  const job: EngineJob = { ...e.job, role: "lead", taskId: null, taskFile: null };
  if (outDir !== undefined) job.outDir = outDir;
  return job;
}

test("аргументы lead с outDir: пишет только в папку плана (правила с //), две пары --add-dir", async () => {
  const e = setup("lead", ["flutter gen-l10n"]);
  const outDir = path.join(e.root, "plan");
  const job = leadJob(e, outDir);
  await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "") }).run(job));
  const a = e.args();
  assert.deepEqual(a, claudeArgs(job));
  assert.equal(a[a.indexOf("--permission-mode") + 1], "default");
  const al = allowed(a);
  for (const bad of ["Edit", "Write", "Bash(git:*)", "Bash(flutter gen-l10n:*)"]) assert.ok(!al.includes(bad), bad);
  assert.ok(outDir.startsWith("/"));
  assert.ok(al.includes(`Edit(/${outDir}/**)`));
  assert.ok(al.includes(`Write(/${outDir}/**)`));
  assert.ok(`Edit(/${outDir}/**)`.startsWith("Edit(//"));
  assert.deepEqual(al.filter((x) => x.startsWith("Edit(") || x.startsWith("Write(")), [`Edit(/${outDir}/**)`, `Write(/${outDir}/**)`]);
  assert.deepEqual(addDirs(a), [path.dirname(boardScript(job)), outDir]);
  assert.equal(a[a.indexOf("--add-dir") + 2], "--add-dir");
});

test("аргументы lead без outDir и без taskFile (проверка связи): нет правил Edit(/Write( и одна пара --add-dir", () => {
  const e = setup("lead");
  const a = claudeArgs(leadJob(e));
  assert.ok(!allowed(a).some((x) => x.startsWith("Edit(") || x.startsWith("Write(")));
  assert.equal(addDirs(a).length, 1);
});

test("аргументы lead с taskFile: правило записи в папку файла задачи абсолютное (//)", () => {
  const e = setup("lead");
  const dir = path.dirname(e.job.taskFile!);
  const al = allowed(claudeArgs(e.job));
  assert.ok(al.includes(`Edit(/${dir}/**)`) && al.includes(`Write(/${dir}/**)`));
  assert.ok(al.every((x) => !x.startsWith("Edit(") || x.startsWith("Edit(//")));
});

test("outDir у исполнителя и проверяющего аргументы не меняет", () => {
  for (const role of ["worker", "reviewer"] as const) {
    const e = setup(role, ["npm test"]);
    assert.deepEqual(claudeArgs({ ...e.job, outDir: path.join(e.root, "plan") }), claudeArgs(e.job), role);
  }
});

test("kbDir: запрет записи в папку базы знаний у любой роли; без kbDir аргументы прежние", () => {
  for (const role of ["worker", "reviewer", "lead"] as const) {
    const e = setup(role, ["npm test"]);
    const kbDir = path.join(e.root, ".tasks", "kb", "T-1");
    const plain = claudeArgs(e.job);
    assert.ok(!plain.includes("--disallowedTools"), role);
    const a = claudeArgs({ ...e.job, kbDir });
    assert.deepEqual(a.slice(0, plain.length), plain, role);
    assert.deepEqual(a.slice(plain.length), ["--disallowedTools", `Edit(/${kbDir}/**)`, `Write(/${kbDir}/**)`], role);
    assert.ok(a[plain.length + 1]!.startsWith("Edit(//"));
  }
});

test("разбор потока: step, text, usage из строки result, end 0", async () => {
  const e = setup();
  fs.writeFileSync(e.file("stream"), STREAM);
  const events = await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  checkContract(events);
  assert.deepEqual(events.slice(0, 5), [
    { type: "text", text: "Читаю задачу" },
    { type: "step", tool: "Read", text: "/t/a.md" },
    { type: "step", tool: "Bash", text: "git status" },
    { type: "step", tool: "Grep", text: "x".repeat(200) },
    { type: "text", text: "это не JSON" },
  ]);
  assert.deepEqual(events[5], {
    type: "text",
    text: "[sheberhana] движок отказал модели в 2 действиях: rm -rf x; WebFetch",
  });
  assert.deepEqual(events[6], {
    type: "usage",
    status: "ok",
    turns: 7,
    input: 11,
    output: 22,
    cache_read: 333,
    cache_write: 44,
    cost_usd: 0.1234,
    model: "claude-sonnet-4,claude-haiku",
  });
  assert.deepEqual(events[7], { type: "end", exit_code: 0 });
  assert.equal(events.length, 8);
});

test("отказы движка — структурно в onDenials один раз и до end; без отказов onDenials не зовётся", async () => {
  const e = setup();
  fs.writeFileSync(e.file("stream"), STREAM);
  const seen: string[] = [];
  e.job.onDenials = (d) => seen.push(JSON.stringify(d));
  await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job), (ev) => {
    if (ev.type === "end") seen.push("end");
  });
  assert.deepEqual(seen, [JSON.stringify([{ tool: "Bash", command: "rm -rf x" }, { tool: "WebFetch" }]), "end"]);

  const quiet = setup();
  fs.writeFileSync(quiet.file("stream"), STREAM.replace(/,"permission_denials":\[[^\]]*\]/, ""));
  let calls = 0;
  quiet.job.onDenials = () => calls++;
  const events = await collect(createClaudeAdapter({ bin: quiet.bin, env: stubEnv(quiet, "stream", { STUB_STREAM: quiet.file("stream") }) }).run(quiet.job));
  assert.equal(calls, 0);
  assert.ok(!events.some((ev) => ev.type === "text" && ev.text.startsWith("[sheberhana] движок отказал")));
});

test("исключение в onDenials не теряет итог запуска: usage и end приходят", async () => {
  const e = setup();
  fs.writeFileSync(e.file("stream"), STREAM);
  e.job.onDenials = () => {
    throw new Error("сбой получателя");
  };
  const events = await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  checkContract(events);
  assert.ok(events.some((ev) => ev.type === "usage"));
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
  // сбой не глотается молча: след в логе запуска
  assert.ok(events.some((ev) => ev.type === "text" && ev.text === "[sheberhana] отказы движка не переданы исполнителю: сбой получателя"));
});

test("parseResult: отказ без команды и с пустой командой — только инструмент", () => {
  const r = parseResult({
    type: "result",
    subtype: "success",
    permission_denials: [{ tool_name: "Bash", tool_input: { command: "  " } }, { tool_name: "Edit" }, "мусор", { tool_name: "Bash", tool_input: { command: "flutter build apk" } }],
  });
  assert.deepEqual(r.denied, [{ tool: "Bash" }, { tool: "Edit" }, { tool: "" }, { tool: "Bash", command: "flutter build apk" }]);
  assert.deepEqual(parseResult({ type: "result" }).denied, []);
  assert.equal(parseResult({ type: "result" }).denials, null);
});

test("звёздочка только у префиксов из таблицы, остальные команды проекта — целиком", () => {
  const e = setup("worker", ["flutter build", "bash scripts/build.sh", "sh", "env FOO=1 make", "sudo", "xargs", "eval", "zsh x.zsh", "bashful run", "/bin/bash x.sh", "/usr/bin/env", "nohup make", "timeout 5 make", "/opt/bin/flutter test", "FOO=1 python3", "npm exec evil", "pnpm dlx evil", "yarn dlx evil", "PYTHON3 -c 1", "find . -exec sh x", "npm test", "cargo clippy", "NPM exec x"]);
  const al = allowed(claudeArgs(e.job));
  assert.deepEqual(al.slice(7), [
    "Bash(flutter build:*)",
    "Bash(bash scripts/build.sh)",
    "Bash(sh)",
    "Bash(env FOO=1 make)",
    "Bash(sudo)",
    "Bash(xargs)",
    "Bash(eval)",
    "Bash(zsh x.zsh)",
    "Bash(bashful run)",
    // шелл и обёртки по basename первого слова, обёртки — тоже только целиком
    "Bash(/bin/bash x.sh)",
    "Bash(/usr/bin/env)",
    "Bash(nohup make)",
    "Bash(timeout 5 make)",
    "Bash(/opt/bin/flutter test:*)",
    // присваивание первым словом — только целиком: FOO=1 python3:* открыл бы любой код
    "Bash(FOO=1 python3)",
    // обходы списка запретов: вне таблицы — без звёздочки
    "Bash(npm exec evil)",
    "Bash(pnpm dlx evil)",
    "Bash(yarn dlx evil)",
    "Bash(PYTHON3 -c 1)",
    "Bash(find . -exec sh x)",
    "Bash(npm test:*)",
    "Bash(cargo clippy:*)",
    "Bash(NPM exec x)",
  ]);
});

test("session_id из потока уходит в onSession один раз; resume даёт --resume и короткое сообщение вместо задания", async () => {
  const e = setup();
  const stream =
    JSON.stringify({ type: "system", subtype: "init", session_id: "abc-123" }) + "\n" + STREAM.replace('"type":"result"', '"type":"result","session_id":"abc-123"');
  fs.writeFileSync(e.file("stream"), stream);
  const ids: string[] = [];
  e.job.onSession = (id) => ids.push(id);
  await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  assert.deepEqual(ids, ["abc-123"]);
  assert.equal(e.args()[1], "задание");
  assert.ok(!e.args().includes("--resume"));

  const r = setup();
  fs.writeFileSync(r.file("stream"), STREAM);
  r.job.resumeSessionId = "abc-123";
  r.job.resumePrompt = "владелец ответил: JSON";
  await collect(createClaudeAdapter({ bin: r.bin, env: stubEnv(r, "stream", { STUB_STREAM: r.file("stream") }) }).run(r.job));
  const args = r.args();
  assert.equal(args[1], "владелец ответил: JSON");
  assert.equal(args[args.indexOf("--resume") + 1], "abc-123");
});

test("статус расхода: не success или is_error — subtype или error", async () => {
  const e = setup();
  const line = (o: object) => JSON.stringify({ type: "result", num_turns: 80, ...o }) + "\n";
  fs.writeFileSync(e.file("stream"), line({ subtype: "error_max_turns", is_error: true }));
  const env = stubEnv(e, "stream", { STUB_STREAM: e.file("stream") });
  let events = await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job));
  let u = events.find((x) => x.type === "usage");
  assert.equal(u?.type === "usage" && u.status, "error_max_turns");
  fs.writeFileSync(e.file("stream"), line({ subtype: "success", is_error: true }));
  events = await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job));
  u = events.find((x) => x.type === "usage");
  assert.equal(u?.type === "usage" && u.status, "success");
  fs.writeFileSync(e.file("stream"), line({ is_error: true }));
  events = await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job));
  u = events.find((x) => x.type === "usage");
  assert.equal(u?.type === "usage" && u.status, "error");
  assert.equal(u?.type === "usage" && u.model, "");
});

test("result с is_error и текстом лимита: end.error с этим текстом, usage приходит", async () => {
  const e = setup();
  const text = "Claude AI usage limit reached|1764079200";
  fs.writeFileSync(e.file("stream"), JSON.stringify({ type: "result", subtype: "success", is_error: true, num_turns: 1, result: text }) + "\n");
  const env = stubEnv(e, "stream", { STUB_STREAM: e.file("stream") });
  const events = await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job));
  assert.ok(events.some((x) => x.type === "usage"));
  const end = events.at(-1)!;
  assert.equal(end.type, "end");
  assert.equal(end.type === "end" && end.error, text);
  // без is_error текст result в ошибку не попадает
  fs.writeFileSync(e.file("stream"), JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }) + "\n");
  const ok = (await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job))).at(-1)!;
  assert.equal(ok.type === "end" && ok.error, undefined);
});

test("заглушка с кодом 1 без result: end 1 без usage", async () => {
  const e = setup();
  const events = await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "fail") }).run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  const end = events.at(-1)!;
  assert.equal(end.type === "end" && end.exit_code, 1);
  assert.match(end.type === "end" ? end.error ?? "" : "", /не вошли/);
});

test("нет команды claude: end ≠ 0 без usage", async () => {
  const e = setup();
  const events = await collect(createClaudeAdapter({ bin: e.file("нет-такой"), env: stubEnv(e, "") }).run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  const end = events.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code !== 0 && end.exit_code !== null);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("отмена во время sleep: end остановлен, вся группа убита", async () => {
  const e = setup();
  const pidFile = e.file("pid");
  const t0 = Date.now();
  const it = createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "sleep", { STUB_PID: pidFile }) }).run(e.job);
  const waiter = setInterval(() => {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim()) e.ac.abort();
  }, 20);
  const events = await collect(it);
  clearInterval(waiter);
  checkContract(events);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: null, error: "остановлен" });
  assert.ok(Date.now() - t0 < 10_000);
  const sleepPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  for (let i = 0; i < 100 && alive(sleepPid); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!alive(sleepPid), "дочерний sleep убит вместе с группой");
});

async function boardRun(role: EngineRole, cmds: string[]): Promise<{ e: Env; texts: string[] }> {
  const e = setup(role);
  fs.writeFileSync(e.file("cmds"), cmds.join("\n") + "\n");
  const env = stubEnv(e, "board", { STUB_CMDS: e.file("cmds"), STUB_SHEBER: boardScript(e.job), SHEBERHANA_SECRET: "секрет" });
  const events = await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job));
  checkContract(events);
  return { e, texts: events.flatMap((x) => (x.type === "text" ? [x.text] : [])) };
}

test("доска исполнителя: note, hold, done проходят; approve, reject и чужая задача — отказ", async () => {
  const { e, texts } = await boardRun("worker", [
    `note SPR-1-X-A w1 "сделал шаг"`,
    `done SPR-1-X-A`,
    `hold SPR-1-X-A "нет доступа"`,
    `approve SPR-1-X-A w1 "сам себе"`,
    `reject SPR-1-X-A w1 "сам себе"`,
    `note SPR-1-X-B w1 "чужая"`,
  ]);
  // окружение без SHEBERHANA_* сервиса, токен в поток не попадает
  assert.match(texts[0]!, /^sheberhana=нет token=\*\*\*$/);
  assert.deepEqual(e.calls.list, ["note сделал шаг", "done", "hold нет доступа"]);
  assert.match(texts[1]!, /^note rc=0 сделано: note/);
  assert.match(texts[2]!, /^done rc=0/);
  assert.match(texts[3]!, /^hold rc=0/);
  assert.match(texts[4]!, /^approve rc=1 .*не выносит решение/);
  assert.match(texts[5]!, /^reject rc=1 /);
  assert.match(texts[6]!, /^note rc=1 .*только свою задачу/);
});

test("доска проверяющего: approve и reject проходят; done и hold — отказ", async () => {
  const { e, texts } = await boardRun("reviewer", [
    `done SPR-1-X-A`,
    `hold SPR-1-X-A "устал"`,
    `reject SPR-1-X-A w1 "поправь файл a.ts"`,
    `approve SPR-1-X-A w1`,
  ]);
  assert.deepEqual(e.calls.list, ["reject поправь файл a.ts", "approve "]);
  assert.match(texts[1]!, /^done rc=1 .*проверяющий не закрывает/);
  assert.match(texts[2]!, /^hold rc=1 /);
  assert.match(texts[3]!, /^reject rc=0/);
  assert.match(texts[4]!, /^approve rc=0/);
});

test("скрипт доски без адреса и токена в окружении не работает", async () => {
  const e = setup();
  const env = stubEnv(e, "", {});
  await collect(createClaudeAdapter({ bin: e.bin, env }).run(e.job));
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(boardScript(e.job), ["note", "SPR-1-X-A", "w1", "x"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /доска недоступна/);
});

test("boardHelp описывает скрипт доски по роли", () => {
  const w = setup("worker");
  const help = createClaudeAdapter().boardHelp!(w.job);
  assert.ok(help.includes(`${boardScript(w.job)} done SPR-1-X-A`));
  const r = setup("reviewer");
  const rh = createClaudeAdapter().boardHelp!(r.job);
  assert.ok(rh.includes(`${boardScript(r.job)} approve SPR-1-X-A w1`));
  assert.ok(!rh.includes(" done "));
});

test("сервис стартует с адаптером claude", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-home-"));
  const { app, url } = await start({ port: 0, home });
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    await app.close();
  }
});

test("parseLine: Read с offset/limit сохраняет text (только путь) и кладёт offset/limit в key", () => {
  const toolLine = (name: string, input: Record<string, unknown>) =>
    parseLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } })).events;

  const [paged] = toolLine("Read", { file_path: "/repo/a.ts", offset: 101, limit: 50 });
  assert.ok(paged && paged.type === "step");
  assert.equal(paged.tool, "Read");
  assert.equal(paged.text, "/repo/a.ts");
  assert.ok(paged.key && paged.key.includes("/repo/a.ts") && paged.key.includes("offset=101") && paged.key.includes("limit=50"));
  assert.doesNotThrow(() => EngineEventSchema.parse(paged));

  // offset=0 не теряется как falsy; разные offset и limit дают разные key
  const [zero] = toolLine("Read", { file_path: "/repo/a.ts", offset: 0, limit: 50 });
  const [onlyOffset] = toolLine("Read", { file_path: "/repo/a.ts", offset: 50 });
  const [onlyLimit] = toolLine("Read", { file_path: "/repo/a.ts", limit: 50 });
  assert.ok(zero?.type === "step" && zero.key?.includes("offset=0"));
  assert.ok(onlyOffset?.type === "step" && onlyLimit?.type === "step");
  assert.notEqual(onlyOffset.key, onlyLimit.key);
  assert.notEqual(paged.key, zero.key);

  // Read без offset/limit: text — путь, key отсутствует (совместимость)
  const [plain] = toolLine("Read", { file_path: "/repo/a.ts" });
  assert.deepEqual(plain, { type: "step", tool: "Read", text: "/repo/a.ts" });

  // Read с pages (PDF): text — путь, key различает диапазоны страниц
  const [pdfA] = toolLine("Read", { file_path: "/repo/doc.pdf", pages: "1-5" });
  const [pdfB] = toolLine("Read", { file_path: "/repo/doc.pdf", pages: "6-10" });
  assert.ok(pdfA?.type === "step" && pdfB?.type === "step");
  assert.equal(pdfA.text, "/repo/doc.pdf");
  assert.notEqual(pdfA.key, pdfB.key);

  // Grep с path/glob и Glob с path: text остаётся pattern, key различает область поиска
  const [grepA] = toolLine("Grep", { pattern: "foo", path: "app/server", glob: "*.ts" });
  const [grepB] = toolLine("Grep", { pattern: "foo", path: "app/web", glob: "*.tsx" });
  assert.ok(grepA?.type === "step" && grepB?.type === "step");
  assert.equal(grepA.text, "foo");
  assert.equal(grepB.text, "foo");
  assert.notEqual(grepA.key, grepB.key);

  const [globA] = toolLine("Glob", { pattern: "**/*.ts", path: "app/server" });
  const [globB] = toolLine("Glob", { pattern: "**/*.ts", path: "app/web" });
  assert.ok(globA?.type === "step" && globB?.type === "step");
  assert.equal(globA.text, "**/*.ts");
  assert.notEqual(globA.key, globB.key);
});

test("адаптер claude вычищает токен доски из step.key", async (t) => {
  const e = setup();
  t.after(() => fs.rmSync(e.root, { recursive: true, force: true }));
  const bin = e.file("claude-scrub");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env bash
printf '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"p","path":"/tmp/%s"}}]}}\\n' "$SHEBER_BOARD_TOKEN"
printf '{"type":"result","subtype":"success","is_error":false,"num_turns":1}\\n'
`,
    { mode: 0o755 },
  );
  const events = await collect(createClaudeAdapter({ bin, env: process.env }).run(e.job));
  checkContract(events);
  const step = events.find((x) => x.type === "step");
  assert.ok(step && step.type === "step");
  assert.equal(step.text, "p");
  assert.equal(step.key, "p path=/tmp/***");
});

test("исключение из job.onStart закрывает сервер доски и гасит дочерний процесс claude", async (t) => {
  const e = setup();
  const servers: http.Server[] = [];
  let boardPort = 0;
  let startedPid: number | undefined;
  t.after(() => {
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
    killGroup(startedPid, "SIGKILL");
    fs.rmSync(e.root, { recursive: true, force: true });
  });
  const origCreateServer = http.createServer as (...args: unknown[]) => http.Server;
  t.mock.method(http, "createServer", (...args: unknown[]) => {
    const s = origCreateServer(...args);
    s.once("listening", () => {
      const addr = s.address() as AddressInfo | null;
      if (addr) boardPort = addr.port;
    });
    servers.push(s);
    return s;
  });

  const bin = e.file("claude-sleep");
  fs.writeFileSync(bin, "#!/usr/bin/env bash\nexec sleep 30\n", { mode: 0o755 });
  e.job.onStart = (pid) => {
    startedPid = pid;
    throw new Error("сбой onStart");
  };

  await assert.rejects(
    collect(createClaudeAdapter({ bin, env: process.env }).run(e.job)),
    { message: "сбой onStart" },
  );

  assert.equal(servers.length, 1, "сервер доски был создан");
  assert.equal(servers[0]!.listening, false, "сервер доски закрыт после исключения onStart");
  assert.ok(boardPort > 0, "порт доски был выдан");
  await assert.rejects(
    fetch(`http://127.0.0.1:${boardPort}/`, { method: "POST" }),
    (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED",
  );
  assert.equal(getEventListeners(e.ac.signal, "abort").length, 0, "подписка на abort снята");

  assert.ok(startedPid !== undefined && startedPid > 0, "onStart получил pid процесса");
  for (let i = 0; i < 100 && alive(startedPid); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!alive(startedPid), "дочерний процесс claude погашен");
});

test("textOnly: --tools \"\" без --allowedTools, --add-dir, Bash, sheber и Read для любой роли (и поверх readOnly)", (t) => {
  const dirs: string[] = [];
  t.after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
  for (const role of ["worker", "reviewer", "lead"] as const) {
    for (const readOnly of [false, true]) {
      const e = setup(role, ["npm test"]);
      dirs.push(e.root);
      const job: EngineJob = {
        ...e.job,
        readOnly,
        textOnly: true,
        model: "haiku",
        outDir: path.join(e.root, "plan"),
        kbDir: path.join(e.root, "kb"),
      };
      const a = claudeArgs(job);
      assert.deepEqual(
        a,
        [
          "-p", "задание",
          "--model", "haiku",
          "--permission-mode", "plan",
          "--output-format", "stream-json", "--verbose",
          "--max-turns", "42",
          "--strict-mcp-config", "--setting-sources", "project,local",
          "--tools", "",
        ],
        `${role} readOnly=${readOnly}`,
      );
      assert.ok(!a.includes("--allowedTools") && !a.includes("--add-dir") && !a.includes("--disallowedTools"));
      for (const bad of ["Bash", "sheber", "Read", "Glob", "Grep", "Edit", "Write", "npm test"]) {
        assert.ok(!a.some((x) => x.includes(bad)), `${role}: неожиданно найдено ${bad}`);
      }
    }
  }
  // без textOnly режим readOnly по-прежнему даёт Read/Glob/Grep/Bash и --allowedTools
  const e = setup("reviewer");
  dirs.push(e.root);
  const ro = claudeArgs({ ...e.job, readOnly: true });
  assert.ok(ro.includes("Read") && ro.includes("Bash") && ro.includes("--allowedTools"));
  // без model в textOnly — модель по умолчанию sonnet
  const def = claudeArgs({ ...e.job, textOnly: true });
  assert.equal(def[def.indexOf("--model") + 1], "sonnet");
});

test("textOnly в адаптере claude: передаёт --tools \"\", не поднимает доску и не передаёт её переменные", async (t) => {
  const e = setup("lead", ["npm test"]);
  t.after(() => fs.rmSync(e.root, { recursive: true, force: true }));
  let servers = 0;
  const origCreateServer = http.createServer as (...args: unknown[]) => http.Server;
  t.mock.method(http, "createServer", (...args: unknown[]) => {
    servers++;
    return origCreateServer(...args);
  });

  const bin = e.file("claude-text-only");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env bash
printf "%s\\n" "$@" > "$STUB_ARGS"
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"url=%s tok=%s"}]}}\\n' "\${SHEBER_BOARD_URL:-нет}" "\${SHEBER_BOARD_TOKEN:-нет}"
printf '{"type":"result","subtype":"success","is_error":false,"num_turns":1}\\n'
`,
    { mode: 0o755 },
  );

  const job: EngineJob = { ...e.job, readOnly: true, textOnly: true };
  const env = stubEnv(e, "", { SHEBER_BOARD_URL: "http://127.0.0.1:9999/", SHEBER_BOARD_TOKEN: "stale-token" });
  const events = await collect(createClaudeAdapter({ bin, env }).run(job));
  checkContract(events);
  assert.deepEqual(e.args(), claudeArgs(job));
  assert.deepEqual(
    events.filter((x) => x.type === "text"),
    [{ type: "text", text: "url=нет tok=нет" }],
  );
  assert.equal(servers, 0, "сервер доски не поднимался");
  assert.equal(fs.existsSync(boardScript(job)), false, "скрипт доски не записывался");
});

test("ответы инструментов: onToolResult с подписью своего шага, после этого шага и до следующих событий", async () => {
  const e = setup();
  const result = STREAM.split("\n").find((l) => l.includes('"type":"result"'))!;
  const tool = (id: string, name: string, input: Record<string, unknown>) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const answer = (id: string, content: unknown, is_error?: boolean) =>
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...(is_error ? { is_error } : {}) }] } });
  fs.writeFileSync(
    e.file("stream"),
    [
      tool("t1", "Bash", { command: "npm test" }),
      answer("t1", "Error: Exit code 1\nfail", true),
      tool("t2", "Read", { file_path: "/t/a.md", offset: 5 }),
      answer("t2", [{ type: "text", text: "строка 5" }, { type: "text", text: "строка 6" }]),
      answer("t9", "ответ на чужой вызов"),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "дальше" }] } }),
      result,
    ].join("\n"),
  );
  const order: string[] = [];
  const answers: unknown[] = [];
  e.job.onToolResult = (a) => {
    order.push(`ответ ${a.tool}`);
    answers.push(a);
  };
  await collect(createClaudeAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job), (ev) => {
    if (ev.type === "step" || ev.type === "text") order.push(`${ev.type} ${ev.type === "step" ? ev.tool : ev.text}`);
  });
  assert.deepEqual(order.slice(0, 5), ["step Bash", "ответ Bash", "step Read", "ответ Read", "text дальше"]);
  assert.deepEqual(answers, [
    { tool: "Bash", key: "npm test", error: true, text: "Error: Exit code 1\nfail" },
    { tool: "Read", key: "/t/a.md offset=5", error: false, text: "строка 5\nстрока 6" },
  ]);
});

test("parseLine: строка user с tool_result — ответы; вызовы — с id и подписью шага", () => {
  const r = parseLine(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/x.ts", limit: 10 } }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] },
    }),
  );
  assert.deepEqual(r.calls, [{ id: "a", tool: "Read", sig: "/x.ts limit=10" }]);
  const u = parseLine(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "x" }, { type: "text", text: "не ответ" }] } }));
  assert.deepEqual(u, { events: [], answers: [{ id: "a", error: false, text: "x" }] });
  assert.deepEqual(parseLine(JSON.stringify({ type: "user", message: { content: "просто текст" } })), { events: [] });
});
