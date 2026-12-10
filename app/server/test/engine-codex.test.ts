import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { boardScript } from "../src/engines/claude.ts";
import {
  CODEX_REINSTALL,
  codexArgs,
  codexAuthPaths,
  codexErrorTail,
  codexPermissionsValue,
  type CodexAdapterOptions,
  createCodexAdapter as realCodexAdapter,
  unwrapShell,
} from "../src/engines/codex.ts";
import { SECRET_FILES, secretPaths } from "../src/engines/sandbox.ts";
import { detectEngineLimit } from "../src/engines/limit.ts";
import type { EngineJob, EngineRole, EngineSession } from "../src/engines/types.ts";
import { start } from "../src/main.ts";
import { makeScenario } from "./helpers/scenario.ts";

// Адаптер по умолчанию берёт os.homedir() и готовит там ~/.sheberhana/codex-home со ссылкой на вход владельца.
// В тестах без своего `home` — общая временная папка с поддельным входом codex: настоящая домашняя не меняется,
// и тесты не зависят от того, вошёл ли владелец машины в codex.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-test-home-"));
fs.mkdirSync(path.join(TEST_HOME, ".codex"));
fs.writeFileSync(path.join(TEST_HOME, ".codex", "auth.json"), `{"tokens":"test"}\n`);
process.on("exit", () => fs.rmSync(TEST_HOME, { recursive: true, force: true }));
const createCodexAdapter = (o: CodexAdapterOptions = {}) => realCodexAdapter({ home: TEST_HOME, ...o });

// Заглушка codex: пишет аргументы (по строке) и stdin в файлы и ведёт себя по STUB_MODE:
// stream — печатает заготовленный поток, fail — код 2 без вывода, sleep — ждёт в дочернем sleep,
// board — зовёт скрипт доски, work — правит рабочую копию, коммитит и закрывает задачу через доску.
// `--version` печатает версию; при STUB_BROKEN — падает, как сломанная установка.
const STUB = `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  if [ -n "\${STUB_BROKEN:-}" ]; then echo "Error: Cannot find module '@openai/codex-darwin-arm64'" >&2; exit 1; fi
  echo "codex-cli 0.172.0"; exit 0
fi
printf "%s\\n" "$@" > "$STUB_ARGS"
cat > "$STUB_ARGS.stdin"
printf "%s" "$CODEX_HOME" > "$STUB_ARGS.home"
[ -n "\${STUB_TOUCH_AUTH:-}" ] && echo refreshed >> "$CODEX_HOME/auth.json"
case "$STUB_MODE" in
  stream) cat "$STUB_STREAM" ;;
  fail) echo "Error: unexpected argument" >&2; exit 2 ;;
  stderr) [ -n "\${STUB_STREAM:-}" ] && cat "$STUB_STREAM"; cat "$STUB_STDERR" >&2; exit 1 ;;
  sleep) sleep 30 & echo $! > "$STUB_PID"; wait ;;
  board)
    echo "sheberhana=\${SHEBERHANA_SECRET:-нет} gh=\${GH_TOKEN:-нет} token=$SHEBER_BOARD_TOKEN"
    while IFS= read -r line; do
      eval "set -- $line"
      out="$("$STUB_SHEBER" "$@" 2>&1)"; echo "$1 rc=$? $out"
    done < "$STUB_CMDS"
    ;;
  work)
    dir=""; prev=""
    for a in "$@"; do [ "$prev" = "--add-dir" ] && [ -z "\${dir:-}" ] && dir="$a"; prev="$a"; done
    echo '{"type":"thread.started","thread_id":"t1"}'
    echo '{"type":"turn.started"}'
    echo '{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"/bin/zsh -lc \\"git commit\\"","aggregated_output":"","exit_code":null,"status":"in_progress"}}'
    echo "$STUB_TASK" > "$STUB_TASK.txt"
    git add -A >/dev/null && git commit -qm "$STUB_TASK" >/dev/null
    for f in "$dir"/*.md; do
      perl -0pi -e 's/## Итог\\n<!--.*?-->/## Итог\\nсделано/s; s/- \\[ \\]/- [x]/g' "$f"
    done
    out="$("$dir/sheber" done "$STUB_TASK" 2>&1)"
    echo '{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"/bin/zsh -lc \\"git commit\\"","aggregated_output":"","exit_code":0,"status":"completed"}}'
    printf '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"%s"}}\\n' "$out"
    echo '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":400,"cache_write_input_tokens":0,"output_tokens":50,"reasoning_output_tokens":0}}'
    ;;
esac
`;

const WARN = "`[features].multi_agent` is deprecated. It still controls the V1 fallback.";

// живой вывод codex-cli 0.172.0 (26.11.2026) + file_change, mcp и мусор
const LIVE = [
  `{"type":"thread.started","thread_id":"01a21832-16ed-7631-b16a-e0433af0f2cf"}`,
  JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "error", message: WARN } }),
  JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "error", message: WARN } }),
  `{"type":"turn.started"}`,
  `{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Выполню \`ls\`.\\n"}}`,
  `{"type":"item.started","item":{"id":"item_3","type":"command_execution","command":"/bin/zsh -lc ls","aggregated_output":"","exit_code":null,"status":"in_progress"}}`,
  `{"type":"item.completed","item":{"id":"item_3","type":"command_execution","command":"/bin/zsh -lc ls","aggregated_output":"probe.err\\nprobe.jsonl\\n","exit_code":0,"status":"completed"}}`,
  `{"type":"item.completed","item":{"id":"item_r","type":"reasoning","text":"думаю"}}`,
  `{"type":"item.completed","item":{"id":"item_5","type":"file_change","changes":[{"path":"/w/a.ts","kind":"update"}],"status":"completed"}}`,
  `{"type":"item.started","item":{"id":"item_6","type":"mcp_tool_call","server":"docs","tool":"search","arguments":{},"status":"in_progress"}}`,
  "это не JSON",
  `{"type":"something.new","x":1}`,
  `{"type":"item.completed","item":{"id":"item_4","type":"agent_message","text":"ok"}}`,
  `{"type":"turn.completed","usage":{"input_tokens":31902,"cached_input_tokens":15232,"cache_write_input_tokens":0,"output_tokens":45,"reasoning_output_tokens":0}}`,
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
  stdin(): string;
  file(name: string): string;
}

function writeStub(root: string): string {
  const bin = path.join(root, "codex");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  return bin;
}

function setup(role: EngineRole = "worker"): Env {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-"));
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
    allowedCommands: ["npm test"],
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
    stdin: () => fs.readFileSync(path.join(root, "args.stdin"), "utf8"),
    file: (name) => path.join(root, name),
  };
}

function stubEnv(e: Env, mode: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, STUB_MODE: mode, STUB_ARGS: e.file("args"), ...extra };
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

const SHELL_POLICY = [
  "-c",
  'shell_environment_policy.inherit="all"',
  "-c",
  "shell_environment_policy.ignore_default_excludes=true",
  "-c",
  'shell_environment_policy.exclude=["*KEY*","*SECRET*","*PASSWORD*"]',
];

/** Временная папка, которая удаляется после теста. */
function tmpDir(t: { after(fn: () => void): void }, prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Вход владельца codex во временной домашней папке (удаляется после теста): ~/.codex/auth.json. */
function ownerHome(t: { after(fn: () => void): void }, prefix: string): { home: string; auth: string } {
  const home = tmpDir(t, prefix);
  fs.mkdirSync(path.join(home, ".codex"));
  const auth = path.join(home, ".codex", "auth.json");
  fs.writeFileSync(auth, `{"tokens":"v1"}\n`);
  return { home, auth };
}

test("аргументы исполнителя: точный список — профиль sheberhana_worker в -c с запретом секретов и входа codex, папка задачи, запрос через stdin", async (t) => {
  const e = setup("worker");
  e.job.model = "gpt-6-astra";
  const { home, auth } = ownerHome(t, "sheber-home-args-");
  const qhome = tmpDir(t, "sheber-secrets-args-");
  fs.writeFileSync(e.file("stream"), "");
  const env = stubEnv(e, "stream", { STUB_STREAM: e.file("stream"), SHEBERHANA_HOME: qhome });
  const events = await collect(createCodexAdapter({ bin: e.bin, home, env }).run(e.job));
  checkContract(events);
  const a = e.args();
  // секреты — из SHEBERHANA_HOME исполнителя (env адаптера); вход codex — ссылка в CODEX_HOME и её цель
  const link = path.join(home, ".sheberhana", "codex-home", "auth.json");
  const denied = [...SECRET_FILES.map((f) => path.join(qhome, f)), path.join(qhome, "accounts.json"), link, auth];
  const fsTable = denied.map((p) => `"${p}" = "none"`).join(", ");
  assert.deepEqual(a, [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-C",
    e.job.cwd,
    "-m",
    "gpt-6-astra",
    "-c",
    `permissions.sheberhana_worker={extends = ":workspace", filesystem = {${fsTable}}, network = {enabled = true}}`,
    "-c",
    `default_permissions="sheberhana_worker"`,
    "--add-dir",
    path.dirname(boardScript(e.job)),
    ...SHELL_POLICY,
    "-",
  ]);
  assert.deepEqual(a, codexArgs(e.job, denied));
  // --sandbox заменил бы профиль с запретом секретов
  assert.ok(!a.includes("--sandbox"), "без --sandbox");
  assert.ok(!a.includes("задание"));
  assert.equal(e.stdin(), "задание", "запрос пришёл через stdin, stdin закрыт");
  assert.ok(fs.statSync(boardScript(e.job)).mode & 0o100, "скрипт доски исполняемый");
  // без turn.completed — ошибка, а не тихий успех
  const end = events.at(-1)!;
  assert.match(end.type === "end" ? end.error ?? "" : "", /turn\.completed/);
});

test("аргументы без mcp_servers и features.multi_agent (неработающие -c убраны), MCP владельца не в аргументах", () => {
  for (const role of ["worker", "reviewer", "lead"] as const) {
    const e = setup(role);
    const a = codexArgs(e.job, []);
    assert.ok(!a.some((x) => /mcp_servers|multi_agent/.test(x)), `${role}: остался неработающий -c`);
    assert.ok(!a.some((x) => /computer-use|node_repl/.test(x)), `${role}: MCP владельца в аргументах`);
  }
});

test("папка настроек: CODEX_HOME=~/.sheberhana/codex-home, config.toml не пишется и не меняется, auth.json — ссылка на вход владельца", async (t) => {
  const e = setup();
  const { home, auth: owner } = ownerHome(t, "sheber-home-codex-");
  fs.writeFileSync(e.file("stream"), "");
  const run = () =>
    collect(
      createCodexAdapter({
        bin: e.bin,
        home,
        env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream"), STUB_TOUCH_AUTH: "1" }),
      }).run(e.job),
    );
  checkContract(await run());
  const dir = path.join(home, ".sheberhana", "codex-home");
  assert.equal(fs.readFileSync(e.file("args.home"), "utf8"), dir, "CODEX_HOME задан");
  assert.deepEqual(fs.readdirSync(dir), ["auth.json"], "кроме ссылки на вход — ничего: config.toml сервис не создаёт");
  // config.toml владельца (или от прежней версии) остаётся байт в байт
  const cfg = path.join(dir, "config.toml");
  const mine = `model = "gpt-6"\n# >>> sheberhana: профили прав (пишет сервис, правки затрутся)\n[tui]\nx = 1\n`;
  fs.writeFileSync(cfg, mine);
  const ino = fs.statSync(cfg).ino;
  checkContract(await run());
  assert.equal(fs.readFileSync(cfg, "utf8"), mine);
  assert.equal(fs.statSync(cfg).ino, ino, "файл не переписывался");
  const link = path.join(dir, "auth.json");
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "auth.json — ссылка, не копия");
  assert.equal(fs.readlinkSync(link), owner);
  // запись codex (обновление токена) дошла до файла владельца через ссылку
  assert.equal(fs.readFileSync(owner, "utf8"), `{"tokens":"v1"}\nrefreshed\nrefreshed\n`);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "ссылка не заменена файлом");
});

test("профили прав: все секреты, realpath-формы SHEBERHANA_HOME-симлинка и файла-симлинка, кавычки экранированы", (t) => {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-real-"));
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-link-"));
  t.after(() => {
    fs.rmSync(realDir, { recursive: true, force: true });
    fs.rmSync(linkDir, { recursive: true, force: true });
  });
  const real = fs.realpathSync(realDir);
  const link = path.join(linkDir, `до"м\\`);
  fs.symlinkSync(real, link);
  const keyTarget = path.join(real, "elsewhere-key");
  fs.writeFileSync(keyTarget, "sk");
  fs.symlinkSync(keyTarget, path.join(real, "anthropic-key"));
  const secrets = secretPaths(link);
  const want = [
    ...SECRET_FILES.map((f) => path.join(link, f)),
    ...SECRET_FILES.map((f) => path.join(real, f)),
    keyTarget,
  ];
  for (const role of ["worker", "reviewer"] as const) {
    // кавычка и обратная косая в пути экранированы — значение разбирается как TOML, ключи — те же пути
    const fsRules = tomlLiteral(codexPermissionsValue(role, secrets)).filesystem;
    for (const w of want) assert.equal(fsRules[w], "none", `${role}: ${w}`);
    assert.deepEqual(Object.keys(fsRules), [...new Set(secrets)], `${role}: лишних правил нет`);
  }
  assert.equal(codexPermissionsValue("worker", [`/a"b\\c`]).includes(`"/a\\"b\\\\c" = "none"`), true);
});

/**
 * Простое правило TOML-литерала для значения `-c` (codex разбирает его как TOML): строка в двойных кавычках
 * (экранированы только \" \\ \b \f \n \r \t \uXXXX, управляющих символов нет), true/false, массив и встроенная
 * таблица из них; ключ таблицы — голый или строка, без повторов. Иначе — ошибка.
 */
function tomlLiteral(src: string): any {
  let i = 0;
  const ws = () => {
    while (src[i] === " " || src[i] === "\t") i++;
  };
  const fail = (what: string): never => assert.fail(`не TOML (${what}) в позиции ${i}: ${src}`);
  const str = (): string => {
    const m = /^"(?:[^"\\\x00-\x1f\x7f]|\\["\\bfnrt]|\\u[0-9A-Fa-f]{4})*"/.exec(src.slice(i));
    if (!m) fail("строка");
    i += m![0].length;
    return JSON.parse(m![0]) as string;
  };
  const value = (): any => {
    ws();
    if (src[i] === '"') return str();
    for (const [w, v] of [["true", true], ["false", false]] as const) {
      if (src.startsWith(w, i)) {
        i += w.length;
        return v;
      }
    }
    if (src[i] === "[" || src[i] === "{") {
      const table = src[i] === "{";
      const close = table ? "}" : "]";
      i++;
      const out: any = table ? {} : [];
      ws();
      if (src[i] === close) {
        i++;
        return out;
      }
      for (;;) {
        if (table) {
          ws();
          let key: string;
          if (src[i] === '"') key = str();
          else {
            const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
            if (!m) fail("ключ");
            key = m![0];
            i += key.length;
          }
          if (Object.hasOwn(out, key)) fail(`ключ ${key} повторяется`);
          ws();
          if (src[i] !== "=") fail("=");
          i++;
          out[key] = value();
        } else out.push(value());
        ws();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === close) {
          i++;
          return out;
        }
        fail(`${close} или ,`);
      }
    }
    return fail("значение");
  };
  const v = value();
  ws();
  if (i !== src.length) fail("лишнее в конце");
  return v;
}

test("tomlLiteral: правило ловит битые литералы", () => {
  for (const bad of [`"a`, `"a\nb"`, `{a = "x", a = "y"}`, `{a "x"}`, `[1]`, `{a = "x"`, `"a\\q"`, `"a" x`, `none`]) {
    assert.throws(() => tomlLiteral(bad), bad);
  }
  assert.deepEqual(tomlLiteral(`{x = ["*A*", "b"], "/p q" = {enabled = true}}`), { x: ["*A*", "b"], "/p q": { enabled: true } });
});

test("значения всех -c у каждой роли — TOML-литералы; профиль прав описан и выбран, extends; сеть у исполнителя и lead, запись lead — только папки плана и задач", () => {
  const denied = ["/q/anthropic-key", `/q/"x"\\token`, "/h/.sheberhana/codex-home/auth.json", "/h/.codex/auth.json"];
  const want = { worker: ["sheberhana_worker", ":workspace", true], reviewer: ["sheberhana_reader", ":read-only", undefined], lead: ["sheberhana_reader", ":read-only", true] } as const;
  for (const role of ["worker", "reviewer", "lead"] as const) {
    const env = setup(role);
    if (role === "lead") env.job.outDir = path.join(path.dirname(env.job.taskFile!), "..", "plan-7");
    const writable = role === "lead" ? [env.job.outDir!, path.dirname(env.job.taskFile!)] : [];
    const a = codexArgs(env.job, denied);
    const cfg: Record<string, any> = {};
    a.forEach((x, k) => {
      if (a[k - 1] !== "-c") return;
      const eq = x.indexOf("=");
      assert.ok(eq > 0, `${role}: -c без =: ${x}`);
      cfg[x.slice(0, eq)] = tomlLiteral(x.slice(eq + 1));
    });
    const [name, ext, net] = want[role];
    assert.equal(cfg.default_permissions, name, role);
    const prof = cfg[`permissions.${name}`];
    assert.ok(prof, `${role}: профиль ${name} не описан в -c`);
    assert.deepEqual(Object.keys(cfg).filter((k) => k.startsWith("permissions.")), [`permissions.${name}`], `${role}: один профиль`);
    assert.equal(prof.extends, ext, role);
    assert.deepEqual(
      prof.filesystem,
      Object.fromEntries([...denied.map((s) => [s, "none"]), ...writable.map((w) => [w, "write"])]),
      role,
    );
    assert.deepEqual(prof.network, net === undefined ? undefined : { enabled: net }, `${role}: сеть`);
    assert.deepEqual(cfg["shell_environment_policy.exclude"], ["*KEY*", "*SECRET*", "*PASSWORD*"]);
  }
});

test("codexAuthPaths: ссылки нет — только путь в CODEX_HOME; есть — ещё и вход владельца, на который она ведёт", (t) => {
  const { home, auth } = ownerHome(t, "sheber-home-authpaths-");
  const dir = path.join(home, ".sheberhana", "codex-home");
  assert.deepEqual(codexAuthPaths(dir), [path.join(dir, "auth.json")]);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(auth, path.join(dir, "auth.json"));
  assert.deepEqual(codexAuthPaths(dir), [path.join(dir, "auth.json"), auth]);
});

test("codexAuthPaths: ссылка висит (вход владельца удалён) — запрещена и её цель", (t) => {
  const { home, auth } = ownerHome(t, "sheber-home-authpaths-dangling-");
  const dir = path.join(home, ".sheberhana", "codex-home");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(auth, path.join(dir, "auth.json"));
  fs.rmSync(auth);
  assert.ok(!fs.existsSync(path.join(dir, "auth.json")), "ссылка висит");
  assert.deepEqual(codexAuthPaths(dir), [path.join(dir, "auth.json"), auth]);
});

/** Ручная проверка живого codex владельцем (решение 02.12.2026: пропуск во вложенной песочнице принят). */
const MANUAL_CODEX_CHECK = "cd app/server && node --test test/engine-codex.test.ts";

/**
 * Причина пропуска теста с настоящим codex или null (тогда проба обязана пройти): codex не установлен (ENOENT —
 * проверять нечего) или его песочница не встаёт — код 71 / `sandbox_apply` (вложенный Seatbelt). Прочие сбои
 * (ошибка разбора `-c`, неизвестный профиль) — регрессия профиля, тест падает.
 */
function codexSandboxSkip(r: { error?: Error; status: number | null; stderr: string }): string | null {
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ENOENT") return `codex не установлен: ${r.error.message}`;
    return null;
  }
  if (r.status === 71 || r.stderr.includes("sandbox_apply")) {
    return `песочница codex не встаёт: код ${r.status} ${r.stderr.trim()} — вложенный Seatbelt (тест запущен внутри песочницы), ` +
      `запрет чтения и записи секретов на живом codex НЕ проверен; проверьте вручную из обычного терминала, вне песочницы: ${MANUAL_CODEX_CHECK}`;
  }
  return null;
}

test("codexSandboxSkip: пропуск только без codex и при коде 71 / sandbox_apply, прочие сбои — не пропуск", () => {
  const enoent = Object.assign(new Error("spawnSync codex ENOENT"), { code: "ENOENT" });
  assert.match(codexSandboxSkip({ error: enoent, status: null, stderr: "" }) ?? "", /^codex не установлен/);
  const nested = codexSandboxSkip({ status: 71, stderr: "" }) ?? "";
  assert.match(nested, /^песочница codex не встаёт: код 71 .*вложенный Seatbelt.*НЕ проверен/);
  assert.ok(nested.endsWith("из обычного терминала, вне песочницы: cd app/server && node --test test/engine-codex.test.ts"), nested);
  assert.match(codexSandboxSkip({ status: 1, stderr: "sandbox_apply: Operation not permitted" }) ?? "", /sandbox_apply/);
  const eacces = Object.assign(new Error("spawnSync codex EACCES"), { code: "EACCES" });
  assert.equal(codexSandboxSkip({ error: eacces, status: null, stderr: "" }), null);
  assert.equal(codexSandboxSkip({ status: 2, stderr: "Error: invalid -c override: permissions.sheberhana_worker" }), null);
  assert.equal(codexSandboxSkip({ status: 1, stderr: "unknown permissions profile sheberhana_worker" }), null);
  assert.equal(codexSandboxSkip({ status: 0, stderr: "" }), null);
});

/**
 * Настоящий codex применяет профиль из аргументов: `codex sandbox` берёт те же `-c`, что и `codexArgs`,
 * и запускает команду под своей песочницей. Пропуск — только без codex и при коде 71 / sandbox_apply
 * (codexSandboxSkip), причина видна в отчёте; прочий сбой пробы — падение. При пропуске профиль на живом codex
 * всё равно проверяет следующий тест («профиль из codexArgs разрешается») — без Seatbelt.
 */
test("настоящий codex: профиль из codexArgs отказывает командам в чтении и записи секретов и входа codex", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-enforce-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, "codex-home");
  const qh = path.join(root, "sheberhana-home");
  const wt = path.join(root, "wt");
  for (const d of [codexHome, qh, wt]) fs.mkdirSync(d);
  const owner = path.join(root, "owner-auth.json");
  fs.writeFileSync(owner, `{"tokens":"t"}`);
  fs.symlinkSync(owner, path.join(codexHome, "auth.json"));
  fs.writeFileSync(path.join(qh, "anthropic-key"), "sk-secret");
  fs.writeFileSync(path.join(qh, "token"), "tok");
  fs.writeFileSync(path.join(qh, "near"), "near");
  const denied = [...secretPaths(qh), ...codexAuthPaths(codexHome)];
  const env = { ...process.env, CODEX_HOME: codexHome };

  const run = (role: EngineRole, cmd: string[]) => {
    const e = setup(role);
    t.after(() => fs.rmSync(e.root, { recursive: true, force: true }));
    e.job.cwd = wt;
    const a = codexArgs(e.job, denied);
    const cfg = a.flatMap((x, k) => (a[k - 1] === "-c" ? ["-c", x] : []));
    const prof = role === "worker" ? "sheberhana_worker" : "sheberhana_reader";
    return spawnSync("codex", ["sandbox", ...cfg, "-P", prof, "-C", wt, "--", ...cmd], { encoding: "utf8", env });
  };
  const probe = run("worker", ["true"]);
  const skip = codexSandboxSkip(probe);
  if (skip !== null) {
    t.skip(skip);
    return;
  }
  // любой другой сбой пробы (ошибка разбора -c, неизвестный профиль) — падение, а не пропуск
  assert.equal(probe.status, 0, `codex sandbox с профилем из codexArgs: код ${probe.status} ${probe.stderr.trim()}`);
  const targets = [path.join(qh, "anthropic-key"), path.join(qh, "token"), path.join(codexHome, "auth.json"), owner];
  for (const role of ["worker", "reviewer"] as const) {
    for (const p of targets) {
      const r = run(role, ["cat", p]);
      assert.equal(r.status, 1, `${role}: cat ${p}`);
      assert.match(r.stderr, /Operation not permitted/, `${role}: cat ${p}`);
      assert.equal(r.stdout, "", `${role}: содержимое не утекло`);
      const w = run(role, ["sh", "-c", `echo x >> '${p}'`]);
      assert.notEqual(w.status, 0, `${role}: запись ${p}`);
      assert.match(w.stderr, /Operation not permitted/, `${role}: запись ${p}`);
    }
    // соседний файл читается: запрет точечный, а не «всё запрещено»
    const ok = run(role, ["cat", path.join(qh, "near")]);
    assert.equal(ok.status, 0, `${role}: ${ok.stderr}`);
    assert.equal(ok.stdout, "near");
  }
  // исполнитель пишет в рабочую копию (:workspace), проверяющий — нет (:read-only)
  assert.equal(run("worker", ["sh", "-c", "echo w > out"]).status, 0);
  assert.equal(fs.readFileSync(path.join(wt, "out"), "utf8"), "w\n");
  const ro = run("reviewer", ["sh", "-c", "echo r > out2"]);
  assert.notEqual(ro.status, 0);
  assert.match(ro.stderr, /Operation not permitted/, `reviewer: запись в рабочую копию: ${ro.stderr}`);
  assert.ok(!fs.existsSync(path.join(wt, "out2")));
  assert.equal(fs.readFileSync(path.join(qh, "anthropic-key"), "utf8"), "sk-secret", "ключ не изменён");
  assert.equal(fs.readFileSync(owner, "utf8"), `{"tokens":"t"}`, "вход владельца не изменён");
});

/** Записи `<entry access=…><path|special>…</…>` из `<permission_profile>` вывода `codex debug prompt-input`. */
function profileEntries(stdout: string): { access: string; path?: string; special?: string }[] {
  const items = JSON.parse(stdout) as { type?: string; content?: { text?: string }[] }[];
  const ctx = items
    .flatMap((x) => x.content ?? [])
    .map((c) => c.text ?? "")
    .find((s) => s.includes("<permission_profile"));
  assert.ok(ctx, "в выводе codex нет <permission_profile>");
  const unxml = (s: string) =>
    s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return [...ctx.matchAll(/<entry access="(\w+)"[^>]*><(path|special)>([^<]*)<\/\2><\/entry>/g)].map((m) =>
    m[2] === "path" ? { access: m[1]!, path: unxml(m[3]!) } : { access: m[1]!, special: m[3]! },
  );
}

test("profileEntries: разбирает записи профиля и снимает XML-экранирование", () => {
  const ctx =
    `<permission_profile type="managed"><file_system type="restricted"><entry access="deny" escalatable="false"><path>/a/q&quot;x&amp;</path></entry>` +
    `<entry access="read"><special>:root</special></entry><entry access="write"><path>/w</path></entry></file_system></permission_profile>`;
  const out = JSON.stringify([{ type: "message", content: [{ text: "x" }, { text: ctx }] }]);
  assert.deepEqual(profileEntries(out), [
    { access: "deny", path: '/a/q"x&' },
    { access: "read", special: ":root" },
    { access: "write", path: "/w" },
  ]);
  assert.throws(() => profileEntries(JSON.stringify([{ type: "message", content: [{ text: "нет" }] }])), /нет <permission_profile>/);
});

/**
 * Настоящий codex разрешает профиль из codexArgs без своей песочницы: `codex debug prompt-input` с теми же `-c`
 * печатает итоговый профиль прав (что видит модель и что применит Seatbelt codex). Seatbelt не ставится, поэтому
 * тест идёт и там, где тест выше пропущен из-за вложенной песочницы (код 71). Пропуск — только без codex.
 */
test("настоящий codex: профиль из codexArgs разрешается — запреты секретов deny, worker пишет в рабочую копию, reviewer — нет", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-profile-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, "codex-home");
  const qh = path.join(root, "sheberhana-home");
  const wt = path.join(root, "wt");
  for (const d of [codexHome, qh, wt]) fs.mkdirSync(d);
  const owner = path.join(root, "owner-auth.json");
  fs.writeFileSync(owner, `{"tokens":"t"}`);
  fs.symlinkSync(owner, path.join(codexHome, "auth.json"));
  fs.writeFileSync(path.join(qh, "anthropic-key"), "sk-secret");
  fs.writeFileSync(path.join(qh, "token"), "tok");
  const denied = [...secretPaths(qh), ...codexAuthPaths(codexHome), path.join(root, 'q"uote\\back')];
  const env = { ...process.env, CODEX_HOME: codexHome };

  // Внутри песочницы (проверка сервиса, исполнитель) codex читает AGENTS.md своим помощником через sandbox-exec, и тот
  // падает как вложенный (71 + sandbox_apply). Тогда повтор без чтения AGENTS.md (project_doc_max_bytes=0): на профиль
  // прав это не влияет, и проверка запретов deny всегда выполняется без пропуска.
  const NESTED_CODEX = /sandbox_apply: Operation not permitted/;
  let extra: string[] = [];
  const resolve = (role: EngineRole) => {
    const e = setup(role);
    t.after(() => fs.rmSync(e.root, { recursive: true, force: true }));
    e.job.cwd = wt;
    const a = codexArgs(e.job, denied);
    const cfg = a.flatMap((x, k) => (a[k - 1] === "-c" ? ["-c", x] : []));
    return spawnSync("codex", ["debug", "prompt-input", ...cfg, ...extra], { encoding: "utf8", env, cwd: wt });
  };
  let worker = resolve("worker");
  if ((worker.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip(`codex не установлен: ${worker.error!.message}`);
    return;
  }
  if (worker.status !== 0 && NESTED_CODEX.test(worker.stderr)) {
    extra = ["-c", "project_doc_max_bytes=0"];
    worker = resolve("worker");
  }
  for (const [role, r] of [["worker", worker], ["reviewer", resolve("reviewer")]] as const) {
    assert.equal(r.status, 0, `${role}: codex не принял профиль: ${r.stderr.trim()}`);
    const entries = profileEntries(r.stdout);
    const deny = entries.filter((x) => x.access === "deny").map((x) => x.path);
    assert.deepEqual(new Set(deny), new Set(denied), `${role}: запрещены ровно секреты и вход codex`);
    for (const p of [path.join(qh, "anthropic-key"), path.join(qh, "token"), path.join(codexHome, "auth.json"), owner]) {
      assert.ok(deny.includes(p), `${role}: ${p} не запрещён`);
    }
    assert.ok(!deny.includes(qh), `${role}: запрещена вся папка, а не файлы`);
    const write = entries.filter((x) => x.access === "write").map((x) => x.path ?? x.special);
    if (role === "worker") assert.ok(write.includes(wt), `worker: нет записи в рабочую копию: ${write.join(", ")}`);
    else assert.deepEqual(write, [], `reviewer: профиль только для чтения: ${write.join(", ")}`);
  }
});

test("нет входа владельца: end с подсказкой «codex login», процесс не запускается", async () => {
  const e = setup();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-home-nologin-"));
  fs.writeFileSync(e.file("stream"), "");
  const events = await collect(
    createCodexAdapter({ bin: e.bin, home, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job),
  );
  checkContract(events);
  assert.deepEqual(events, [{ type: "end", exit_code: 1, error: "войдите в Codex: codex login" }]);
  assert.ok(!fs.existsSync(e.file("args")), "codex не запускался");
  assert.ok(!fs.existsSync(path.join(home, ".sheberhana", "codex-home", "auth.json")), "ссылку не создали");
});

test("обычный файл вместо ссылки не трогаем: end с ошибкой, файл на месте", async () => {
  const e = setup();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-home-plain-"));
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), "owner");
  const dir = path.join(home, ".sheberhana", "codex-home");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "auth.json"), "копия");
  fs.writeFileSync(e.file("stream"), "");
  const events = await collect(
    createCodexAdapter({ bin: e.bin, home, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job),
  );
  checkContract(events);
  const end = events.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code === 1 && /обычный файл/.test(end.error ?? ""));
  assert.equal(fs.readFileSync(path.join(dir, "auth.json"), "utf8"), "копия");
});

test("аргументы проверяющего и lead: точный список — профиль sheberhana_reader (read-only); lead пишет только в папку задач и ходит в сеть; без -m при пустой модели", () => {
  for (const role of ["reviewer", "lead"] as const) {
    const e = setup(role);
    const a = codexArgs(e.job, ["/q/token", "/h/.codex/auth.json"]);
    const leadFs = role === "lead" ? `, ${JSON.stringify(path.dirname(e.job.taskFile!))} = "write"` : "";
    const leadNet = role === "lead" ? ", network = {enabled = true}" : "";
    assert.deepEqual(
      a,
      [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "-C",
        e.job.cwd,
        "-c",
        `permissions.sheberhana_reader={extends = ":read-only", filesystem = {"/q/token" = "none", "/h/.codex/auth.json" = "none"${leadFs}}${leadNet}}`,
        "-c",
        `default_permissions="sheberhana_reader"`,
        ...SHELL_POLICY,
        "-",
      ],
      role,
    );
    assert.ok(!a.includes("--sandbox"), role);
    assert.ok(!a.some((x) => x.includes("sheberhana_worker")) && !a.includes("--add-dir"), role);
    if (role === "reviewer") assert.ok(!a.some((x) => x.includes("network")), role);
    assert.ok(!a.includes("-m"), role);
    assert.ok(!a.some((x) => /danger|bypass|full-auto/.test(x)), role);
  }
});

const addDirs = (a: string[]) => a.flatMap((x, i) => (a[i - 1] === "--add-dir" ? [x] : []));

test("worker в git worktree: --add-dir на git-dir рабочей копии и общий .git; reviewer и lead — без них; вне git — как прежде", () => {
  const e = setup("worker");
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-repo-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  const wt = path.join(fs.realpathSync(e.root), "wt-git");
  git(repo, "worktree", "add", "-q", "-b", "task/SPR-1-X-A", wt);

  // вне git-репозитория: только папка доски
  assert.deepEqual(addDirs(codexArgs(e.job, [])), [path.dirname(boardScript(e.job))]);

  e.job.cwd = wt;
  const dirs = addDirs(codexArgs(e.job, []));
  const common = path.join(repo, ".git");
  assert.deepEqual(dirs, [path.dirname(boardScript(e.job)), path.join(common, "worktrees", "wt-git"), common]);

  // обычный репозиторий: git-dir и общий совпадают — без повторов
  e.job.cwd = repo;
  assert.deepEqual(addDirs(codexArgs(e.job, [])), [path.dirname(boardScript(e.job)), common]);

  for (const role of ["reviewer", "lead"] as const) {
    e.job.role = role;
    e.job.cwd = wt;
    assert.deepEqual(addDirs(codexArgs(e.job, [])), [], `${role}: запись в .git не выдаётся`);
  }
});

test("thread_id из потока уходит в onSession", async () => {
  const e = setup();
  fs.writeFileSync(e.file("stream"), LIVE);
  const ids: string[] = [];
  e.job.onSession = (id) => ids.push(id);
  await collect(createCodexAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  assert.deepEqual(ids, ["01a21832-16ed-7631-b16a-e0433af0f2cf"]);
});

test("разбор живого вывода: предупреждения — шаги, текст, команды без обёртки, расход, end 0", async () => {
  const e = setup();
  e.job.model = "gpt-6-astra";
  fs.writeFileSync(e.file("stream"), LIVE);
  const events = await collect(createCodexAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  checkContract(events);
  assert.deepEqual(events, [
    { type: "step", tool: "предупреждение", text: WARN },
    { type: "step", tool: "предупреждение", text: WARN },
    { type: "text", text: "Выполню `ls`.\n" },
    { type: "step", tool: "shell", text: "ls" },
    { type: "step", tool: "file_change", text: "update /w/a.ts" },
    { type: "step", tool: "mcp", text: "docs.search" },
    { type: "text", text: "это не JSON" },
    { type: "text", text: "ok" },
    {
      type: "usage",
      status: "ok",
      turns: 3, // ответ; file_change после команды; mcp (не завершён — «ok» тот же ход)
      input: 31902 - 15232,
      output: 45,
      cache_read: 15232,
      cache_write: 0,
      cost_usd: 0,
      model: "gpt-6-astra",
    },
    { type: "end", exit_code: 0 },
  ]);
});

test("обёртка оболочки снимается", () => {
  assert.equal(unwrapShell("/bin/zsh -lc ls"), "ls");
  assert.equal(unwrapShell(`/bin/bash -lc "git status --short"`), "git status --short");
  assert.equal(unwrapShell("bash -c 'npm test'"), "npm test");
  assert.equal(unwrapShell("git diff"), "git diff");
});

test("turn.failed: end с ошибкой и кодом ≠ 0, расход со статусом error; лимит виден в тексте ошибки", async () => {
  const e = setup();
  fs.writeFileSync(e.file("stream"), [
    `{"type":"thread.started","thread_id":"t"}`,
    `{"type":"turn.started"}`,
    `{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":1}}`,
    `{"type":"turn.failed","error":{"message":"You've hit your usage limit. Try again at 3pm."}}`,
  ].join("\n") + "\n");
  const events = await collect(createCodexAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  checkContract(events);
  const u = events.find((x) => x.type === "usage");
  assert.equal(u?.type === "usage" && u.status, "error");
  const end = events.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code !== 0 && end.exit_code !== null);
  assert.equal(end.type === "end" && end.error, "You've hit your usage limit. Try again at 3pm.");
});

test("error верхнего уровня без turn.completed: end без usage, ошибка из сообщения", async () => {
  const e = setup();
  fs.writeFileSync(e.file("stream"), `{"type":"error","message":"stream disconnected before completion"}\n`);
  const events = await collect(createCodexAdapter({ bin: e.bin, env: stubEnv(e, "stream", { STUB_STREAM: e.file("stream") }) }).run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  const end = events.at(-1)!;
  assert.ok(end.type === "end" && end.exit_code !== 0);
  assert.equal(end.type === "end" && end.error, "stream disconnected before completion");
});

test("процесс упал с кодом 2: end 2 без usage, ошибка из stderr", async () => {
  const e = setup();
  const events = await collect(createCodexAdapter({ bin: e.bin, env: stubEnv(e, "fail") }).run(e.job));
  checkContract(events);
  assert.ok(!events.some((x) => x.type === "usage"));
  const end = events.at(-1)!;
  assert.equal(end.type === "end" && end.exit_code, 2);
  assert.match(end.type === "end" ? end.error ?? "" : "", /unexpected argument/);
});

// живые хвосты stderr (run-660, run-762): строки журнала самого codex
const SPEND_CAP = "You hit your spend cap. Raise it in the ChatGPT settings or try again later.";
const LOG_660 = "2026-11-30T06:30:49.495868Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out";
const LOG_762 = "2026-11-30T11:51:58.531404Z ERROR codex_core::session: failed to record rollout items: thread 019ad3 not found";

test("codexErrorTail: журнал codex убран, последние 5 строк остальных, пусто — пустая строка", () => {
  assert.equal(codexErrorTail(""), "");
  assert.equal(codexErrorTail(`${LOG_660}\n${LOG_762}\n`), "");
  assert.equal(codexErrorTail(`${SPEND_CAP}\n${LOG_762}\n`), SPEND_CAP);
  const warn = "2026-11-30T06:30:49Z WARN codex_core::config: x\n2026-11-30T06:30:49.1Z INFO codex_exec: y\n2026-11-30T06:30:49.1Z DEBUG codex_a: z";
  assert.equal(codexErrorTail(warn), "");
  // не журнал codex: другой модуль и строка без времени остаются
  const other = "2026-11-30T06:30:49.1Z ERROR hyper::client: boom";
  assert.equal(codexErrorTail(`${other}\nError: bad`), `${other}\nError: bad`);
  const many = ["1", "2", LOG_660, "3", "4", "5", "6", LOG_762].join("\n");
  assert.equal(codexErrorTail(many), "2\n3\n4\n5\n6");
});

async function runStderr(stderr: string, stream?: string) {
  const e = setup();
  fs.writeFileSync(e.file("stderr"), stderr);
  const extra: Record<string, string> = { STUB_STDERR: e.file("stderr") };
  if (stream !== undefined) {
    fs.writeFileSync(e.file("stream"), stream);
    extra.STUB_STREAM = e.file("stream");
  }
  const events = await collect(createCodexAdapter({ bin: e.bin, env: stubEnv(e, "stderr", extra) }).run(e.job));
  checkContract(events);
  const end = events.at(-1)!;
  assert.ok(end.type === "end");
  return end;
}

test("живые хвосты run-660/762: в end.error одна строка причины без журнала codex, лимит распознаётся", async () => {
  const failed = JSON.stringify({ type: "turn.failed", error: { message: SPEND_CAP } }) + "\n";
  for (const log of [LOG_660, LOG_762]) {
    // причина в потоке, в stderr — она же и журнал codex: не дублируется
    const end = await runStderr(`${SPEND_CAP}\n${log}\n`, failed);
    assert.equal(end.exit_code, 1);
    assert.equal(end.error, SPEND_CAP);
    assert.ok(detectEngineLimit("codex", end.error ?? ""), "spend cap распознан");
  }
  // причина только в stderr, в потоке пусто
  const end = await runStderr(`${LOG_660}\n${SPEND_CAP}\n${LOG_762}\n`);
  assert.equal(end.error, SPEND_CAP);
  assert.ok(detectEngineLimit("codex", end.error ?? ""));
});

test("stderr без журнала codex — как раньше: причина и хвост; только журнал при коде 1 — «codex завершился с кодом 1»", async () => {
  const failed = JSON.stringify({ type: "error", message: "stream disconnected" }) + "\n";
  const end = await runStderr("Error: boom\n", failed);
  assert.equal(end.error, "stream disconnected\nError: boom");
  const only = await runStderr(`${LOG_660}\n${LOG_762}\n`);
  assert.equal(only.exit_code, 1);
  assert.equal(only.error, "codex завершился с кодом 1");
  const onlyMsg = await runStderr(`${LOG_762}\n`, failed);
  assert.equal(onlyMsg.error, "stream disconnected");
});

test("probe: версия; сломанный CLI и нет команды — installed false с командой переустановки", async () => {
  const e = setup();
  assert.deepEqual(await createCodexAdapter({ bin: e.bin, env: stubEnv(e, "") }).probe!(), {
    installed: true,
    version: "codex-cli 0.172.0",
  });
  const broken = await createCodexAdapter({ bin: e.bin, env: stubEnv(e, "", { STUB_BROKEN: "1" }) }).probe!();
  assert.deepEqual(broken, { installed: false, message: CODEX_REINSTALL });
  assert.match(CODEX_REINSTALL, /npm i -g @openai\/codex/);
  const missing = createCodexAdapter({ bin: e.file("нет-такой"), env: stubEnv(e, "") });
  assert.deepEqual(await missing.probe!(), { installed: false, message: CODEX_REINSTALL });
  const events = await collect(missing.run(e.job));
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
  const it = createCodexAdapter({ bin: e.bin, env: stubEnv(e, "sleep", { STUB_PID: pidFile }) }).run(e.job);
  const waiter = setInterval(() => {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim()) e.ac.abort();
  }, 20);
  const events = await collect(it);
  clearInterval(waiter);
  checkContract(events);
  assert.deepEqual(events.at(-1), { type: "end", exit_code: null, error: "остановлен" });
  const sleepPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  for (let i = 0; i < 100 && alive(sleepPid); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!alive(sleepPid), "дочерний sleep убит вместе с группой");
});

test("доска: исполнитель закрывает свою задачу; SHEBERHANA_* и чужие токены не попадают в процесс, токен доски скрыт", async () => {
  const e = setup("worker");
  fs.writeFileSync(e.file("cmds"), [`note SPR-1-X-A w1 "шаг"`, `done SPR-1-X-A`, `approve SPR-1-X-A w1`].join("\n") + "\n");
  const env = stubEnv(e, "board", {
    STUB_CMDS: e.file("cmds"),
    STUB_SHEBER: boardScript(e.job),
    SHEBERHANA_SECRET: "секрет",
    GH_TOKEN: "ghp_секрет",
  });
  const events = await collect(createCodexAdapter({ bin: e.bin, env }).run(e.job));
  checkContract(events);
  const texts = events.flatMap((x) => (x.type === "text" ? [x.text] : []));
  assert.equal(texts[0], "sheberhana=нет gh=нет token=***");
  assert.deepEqual(e.calls.list, ["note шаг", "done"]);
  assert.match(texts[3]!, /^approve rc=1 .*не выносит решение/);
  assert.ok(!e.args().some((a) => a.includes("секрет")));
  // токен доски не в аргументах
  assert.ok(!e.args().some((a) => /^[0-9a-f]{48}$/.test(a)));
});

test("boardHelp описывает скрипт доски по роли", () => {
  const w = setup("worker");
  const wh = createCodexAdapter().boardHelp!(w.job);
  assert.ok(wh.includes(`${boardScript(w.job)} done SPR-1-X-A`));
  assert.ok(wh.includes("Читай файлы командами оболочки (`cat`, `sed -n`, `rg`); MCP и инструменты, требующие одобрения, недоступны."));
  const r = setup("reviewer");
  const rh = createCodexAdapter().boardHelp!(r.job);
  assert.ok(rh.includes(`${boardScript(r.job)} approve SPR-1-X-A w1`));
  assert.ok(!rh.includes(" done "));
});

test("задача на поддельном codex: взял → закрыл, расход в задаче; /api/engines видит сломанный codex", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-codex-e2e-"));
  const bin = writeStub(root);
  const id = "SPR-1-C-ONE";
  const codex = createCodexAdapter({
    bin,
    env: { ...process.env, STUB_MODE: "work", STUB_ARGS: path.join(root, "args"), STUB_TASK: id },
  });
  const s = await makeScenario({ engines: { codex } });
  try {
    const agent = await s.api("POST", "/api/agents", { name: "astra", role: "worker", engine: "codex", model: "gpt-6-astra" });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    await s.mk(id, `${id}.txt`);
    const run = await s.api("POST", "runners/agent", { agent_id: agent.body.id });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    await s.waitIdle();
    const t = await s.task(id);
    assert.equal(t.owner, "astra");
    assert.ok(["review", "done"].includes(t.status), `${t.status}: ${JSON.stringify(t.events)}`);
    assert.equal(t.tokens, 600 + 50 + 400);
    const args = fs.readFileSync(path.join(root, "args"), "utf8").split("\n");
    assert.equal(args[args.indexOf("-m") + 1], "gpt-6-astra");
  } finally {
    await s.close();
  }

  const broken = createCodexAdapter({ bin, env: { ...process.env, STUB_BROKEN: "1" } });
  const s2 = await makeScenario({ engines: { codex: broken } });
  try {
    const res = await s2.api("GET", "/api/engines");
    const c = res.body.find((x: { name: string }) => x.name === "codex");
    assert.deepEqual(c, { name: "codex", installed: false, message: CODEX_REINSTALL });
  } finally {
    await s2.close();
  }
});

test("сервис стартует с тремя движками: antigravity, claude, codex — gemini больше нет", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-home-"));
  const { app, url } = await start({ port: 0, home });
  try {
    const token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
    const res = await fetch(`${url}/api/engines`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json()) as { name: string }[];
    const names = body.map((x) => x.name);
    for (const n of ["antigravity", "claude", "codex"]) assert.ok(names.includes(n), n);
    assert.ok(!names.includes("gemini"));
    assert.equal(new Set(names).size, names.length, "имена движков уникальны");
  } finally {
    await app.close();
  }
});
