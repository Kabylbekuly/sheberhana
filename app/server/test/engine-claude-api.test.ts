import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { EngineEventSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { claudeBoardHelp } from "../src/engines/claude.ts";
import { createClaudeApiAdapter, readApiKey } from "../src/engines/claude-api.ts";
import { createClaudeApiProxy } from "../src/engines/claude-api-proxy.ts";
import { detectEngineLimit } from "../src/engines/limit.ts";
import type { EngineAdapter, EngineJob, EngineSession } from "../src/engines/types.ts";

const KEY = "sk-ant-api03-SECRETkey123";

// Заглушка claude: пишет аргументы и окружение в файлы; --version — печатает версию;
// STUB_MODE: ok — печатает токен запуска строкой, в тексте и в шаге, ключ из файла (как сделал бы агент через Bash),
// затем result с ценой; fail — токен и ключ из файла в stderr и код 1; credit — result с ошибкой «Credit balance is too low».
const STUB = `#!/usr/bin/env bash
printf "%s\\n" "$@" > "$STUB_ARGS"
env > "$STUB_ENV"
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
case "$STUB_MODE" in
  ok)
    echo "plain $ANTHROPIC_API_KEY"
    echo "file $(cat "$STUB_KEYFILE")"
    echo "{\\"type\\":\\"assistant\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"key=$ANTHROPIC_API_KEY\\"},{\\"type\\":\\"tool_use\\",\\"name\\":\\"Bash\\",\\"input\\":{\\"command\\":\\"echo $ANTHROPIC_API_KEY\\"}},{\\"type\\":\\"tool_use\\",\\"name\\":\\"Read\\",\\"input\\":{\\"file_path\\":\\"/k/$ANTHROPIC_API_KEY\\",\\"offset\\":1}}]}}"
    echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"num_turns\\":3,\\"total_cost_usd\\":0.37,\\"result\\":\\"ok\\",\\"usage\\":{\\"input_tokens\\":10,\\"output_tokens\\":20,\\"cache_read_input_tokens\\":1,\\"cache_creation_input_tokens\\":2},\\"modelUsage\\":{\\"claude-sonnet-4\\":{}}}"
    ;;
  fail) echo "boom $ANTHROPIC_API_KEY $(cat "$STUB_KEYFILE")" >&2; exit 1 ;;
  credit) echo '{"type":"result","subtype":"success","is_error":true,"result":"Credit balance is too low"}'; exit 1 ;;
esac
`;

function session(): EngineSession {
  const ok = () => Promise.resolve({ ok: true, message: "ok" });
  return { note: ok, hold: ok, done: ok, approve: ok, reject: ok };
}

interface Env {
  root: string;
  bin: string;
  keyFile: string;
  job: EngineJob;
  ac: AbortController;
  env(mode: string): NodeJS.ProcessEnv;
  launched(): boolean;
  childEnv(): Map<string, string>;
  childEnvRaw(): string;
  /** Адаптер с заглушкой и своим прокси (прокси закрывается после теста). */
  adapter(mode: string, upstream?: string): EngineAdapter;
}

function setup(t: { after(fn: () => void | Promise<void>): void }): Env {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-claude-api-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "SPR-1-X-A.md");
  fs.writeFileSync(taskFile, "# задача\n");
  const ac = new AbortController();
  const job: EngineJob = {
    role: "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile,
    cwd: wt,
    prompt: "задание",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: session(),
    signal: ac.signal,
  };
  const args = path.join(root, "args");
  const envFile = path.join(root, "env");
  const keyFile = path.join(root, "anthropic-key");
  const env = (mode: string): NodeJS.ProcessEnv => ({
    ...process.env,
    STUB_MODE: mode,
    STUB_ARGS: args,
    STUB_ENV: envFile,
    STUB_KEYFILE: keyFile,
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-sub",
    ANTHROPIC_AUTH_TOKEN: "auth-sub",
    ANTHROPIC_API_KEY: "service-env-key",
    ANTHROPIC_BASE_URL: "https://elsewhere.example",
    SHEBERHANA_SECRET: "q",
  });
  return {
    root,
    bin,
    keyFile,
    job,
    ac,
    env,
    adapter: (mode, upstream = "http://127.0.0.1:9") => {
      const proxy = createClaudeApiProxy({ keyFile, upstream });
      t.after(() => proxy.close());
      return createClaudeApiAdapter({ bin, env: env(mode), keyFile, proxy });
    },
    launched: () => fs.existsSync(args),
    childEnvRaw: () => fs.readFileSync(envFile, "utf8"),
    childEnv: () => {
      const m = new Map<string, string>();
      for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
        const i = line.indexOf("=");
        if (i > 0) m.set(line.slice(0, i), line.slice(i + 1));
      }
      return m;
    },
  };
}

function writeKey(file: string, content: string, mode: number): void {
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(EngineEventSchema.parse(e));
  return out;
}

test("адаптер claude-api: имя, продолжение сессии, платный, доска как у claude", (t) => {
  const e = setup(t);
  const a = createClaudeApiAdapter({ bin: e.bin, keyFile: e.keyFile });
  assert.equal(a.name, "claude-api");
  assert.equal(a.resume, true);
  assert.equal(a.paid, true);
  assert.equal(a.boardHelp, claudeBoardHelp);
});

test("readApiKey: нет файла → причина с путём и chmod", async (t) => {
  const e = setup(t);
  assert.deepEqual(await readApiKey(e.keyFile), {
    error: `нет файла ключа ${e.keyFile} — положите туда ключ API Anthropic и выполните chmod 600 ${e.keyFile}`,
  });
});

test("readApiKey: путь внутри файла (ENOTDIR) → «не читается» с кодом", async (t) => {
  const e = setup(t);
  const bad = path.join(e.bin, "key");
  assert.deepEqual(await readApiKey(bad), { error: `файл ключа ${bad} не читается: ENOTDIR` });
});

test("readApiKey: папка вместо файла → отказ", async (t) => {
  const e = setup(t);
  fs.mkdirSync(e.keyFile, { mode: 0o700 });
  assert.deepEqual(await readApiKey(e.keyFile), { error: `${e.keyFile} — не файл ключа` });
});

test("readApiKey: права 0644, 0640, 0601 → отказ chmod 600", async (t) => {
  const e = setup(t);
  for (const mode of [0o644, 0o640, 0o601]) {
    writeKey(e.keyFile, KEY, mode);
    assert.deepEqual(await readApiKey(e.keyFile), { error: `права файла ключа шире 0600 — выполните chmod 600 ${e.keyFile}` });
  }
});

test("readApiKey: симлинк на файл 0600 → отказ, ключ не читается", async (t) => {
  const e = setup(t);
  const target = `${e.keyFile}.real`;
  writeKey(target, KEY, 0o600);
  fs.symlinkSync(target, e.keyFile);
  assert.deepEqual(await readApiKey(e.keyFile), { error: `${e.keyFile} — символическая ссылка: положите ключ в обычный файл` });
  assert.deepEqual(await readApiKey(target), { key: KEY });
});

test("readApiKey: пустой файл (одни пробелы) → отказ", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, " \n", 0o600);
  assert.deepEqual(await readApiKey(e.keyFile), { error: `файл ключа ${e.keyFile} пуст — положите туда ключ API Anthropic` });
});

test("readApiKey: файл без права чтения → «не читается»", { skip: process.getuid?.() === 0 }, async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o000);
  assert.deepEqual(await readApiKey(e.keyFile), { error: `файл ключа ${e.keyFile} не читается: EACCES` });
});

test("readApiKey: 0600 и 0400 → ключ без перевода строки", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, `${KEY}\n`, 0o600);
  assert.deepEqual(await readApiKey(e.keyFile), { key: KEY });
  writeKey(e.keyFile, KEY, 0o400);
  assert.deepEqual(await readApiKey(e.keyFile), { key: KEY });
});

test("readApiKey: FIFO вместо файла → «не файл ключа» сразу, без зависания на open", async (t) => {
  const e = setup(t);
  try {
    execFileSync("mkfifo", ["-m", "600", e.keyFile]);
  } catch {
    t.skip("mkfifo недоступен");
    return;
  }
  const r = await Promise.race([readApiKey(e.keyFile), new Promise((res) => setTimeout(() => res("завис"), 2000).unref())]);
  assert.deepEqual(r, { error: `${e.keyFile} — не файл ключа` });
});

test("readApiKey: ошибка чтения после open → «не читается» с кодом, дескриптор закрыт", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const realOpen = fs.promises.open;
  let closed = 0;
  t.mock.method(fs.promises, "open", async (...args: Parameters<typeof realOpen>) => {
    const fh = await realOpen(...args);
    const realClose = fh.close.bind(fh);
    return Object.assign(fh, {
      readFile: async () => {
        throw Object.assign(new Error("io"), { code: "EIO" });
      },
      close: async () => {
        closed++;
        await realClose();
      },
    });
  });
  assert.deepEqual(await readApiKey(e.keyFile), { error: `файл ключа ${e.keyFile} не читается: EIO` });
  assert.equal(closed, 1);
});

for (const [name, prep, reason] of [
  ["нет файла", (_f: string) => {}, (f: string) => `нет файла ключа ${f} — положите туда ключ API Anthropic и выполните chmod 600 ${f}`],
  ["пустой файл", (f: string) => writeKey(f, "", 0o600), (f: string) => `файл ключа ${f} пуст — положите туда ключ API Anthropic`],
  ["права 0644", (f: string) => writeKey(f, KEY, 0o644), (f: string) => `права файла ключа шире 0600 — выполните chmod 600 ${f}`],
] as const) {
  test(`claude-api ${name}: probe «не установлен», run — end с причиной без запуска CLI`, async (t) => {
    const e = setup(t);
    prep(e.keyFile);
    const a = e.adapter("ok");
    assert.deepEqual(await a.probe!(), { installed: false, message: reason(e.keyFile) });
    assert.equal(e.launched(), false);
    const events = await collect(a.run(e.job));
    assert.deepEqual(events, [{ type: "end", exit_code: 1, error: reason(e.keyFile) }]);
    assert.equal(e.launched(), false);
  });
}

test("claude-api probe с ключом 0600: версия CLI, в окружении ни ключа, ни подписки", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const a = e.adapter("ok");
  assert.deepEqual(await a.probe!(), { installed: true, version: "9.9.9 (Claude Code)" });
  assert.equal(e.childEnvRaw().includes(KEY), false);
  const env = e.childEnv();
  assert.equal(env.has("ANTHROPIC_API_KEY"), false);
  assert.equal(env.has("ANTHROPIC_BASE_URL"), false);
  assert.equal(env.has("CLAUDE_CODE_OAUTH_TOKEN"), false);
  assert.equal(env.has("ANTHROPIC_AUTH_TOKEN"), false);
});

test("claude-api probe: CLI не найден → не установлен", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const a = createClaudeApiAdapter({ bin: path.join(e.root, "нет-claude"), env: e.env("ok"), keyFile: e.keyFile });
  assert.deepEqual(await a.probe!(), { installed: false, message: "команда claude не установлена" });
});

test("claude-api run 0600: в окружении CLI прокси и токен запуска, настоящего ключа нет; секреты в событиях → ***, cost_usd 0", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, `${KEY}\n`, 0o600);
  const a = e.adapter("ok");
  const events = await collect(a.run(e.job));

  assert.equal(e.childEnvRaw().includes(KEY), false);
  const env = e.childEnv();
  assert.match(env.get("ANTHROPIC_BASE_URL") ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  const token = env.get("ANTHROPIC_API_KEY") ?? "";
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(env.has("CLAUDE_CODE_OAUTH_TOKEN"), false);
  assert.equal(env.has("ANTHROPIC_AUTH_TOKEN"), false);
  assert.equal(env.has("SHEBERHANA_SECRET"), false);

  const json = JSON.stringify(events);
  assert.equal(json.includes(KEY), false);
  assert.equal(json.includes(token), false);
  assert.deepEqual(events.filter((x) => x.type === "text").map((x) => x.text), ["plain ***", "file ***", "key=***"]);
  const steps = events.filter((x) => x.type === "step");
  assert.deepEqual(steps, [
    { type: "step", tool: "Bash", text: "echo ***" },
    { type: "step", tool: "Read", text: "/k/***", key: "/k/*** offset=1" },
  ]);
  const usage = events.find((x) => x.type === "usage");
  assert.ok(usage && usage.type === "usage");
  assert.equal(usage.cost_usd, 0);
  assert.equal(usage.input, 10);
  assert.equal(usage.output, 20);
  assert.equal(usage.cache_read, 1);
  assert.equal(usage.cache_write, 2);
  assert.equal(usage.model, "claude-sonnet-4");
  assert.deepEqual(events.at(-1), { type: "end", exit_code: 0 });
});

test("claude-api run: токен и ключ в stderr при падении CLI → *** в end.error", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const a = e.adapter("fail");
  const events = await collect(a.run(e.job));
  assert.equal(JSON.stringify(events).includes(KEY), false);
  assert.deepEqual(events, [{ type: "end", exit_code: 1, error: "boom *** ***" }]);
});

test("claude-api run: ключ читается заново при каждом запуске, токен у каждого запуска свой", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const a = e.adapter("fail");
  await collect(a.run(e.job));
  const first = e.childEnv().get("ANTHROPIC_API_KEY");
  writeKey(e.keyFile, "sk-ant-new-777", 0o600);
  const events = await collect(a.run(e.job));
  assert.notEqual(e.childEnv().get("ANTHROPIC_API_KEY"), first);
  assert.deepEqual(events, [{ type: "end", exit_code: 1, error: "boom *** ***" }]);
});

test("claude-api run: токен действует через прокси, пока идёт запуск; после конца — 401", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const seen: (string | undefined)[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers["x-api-key"] as string | undefined);
    req.resume();
    req.on("end", () => res.end("{}"));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => upstream.close(() => r())));
  const a = e.adapter("ok", `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);

  const call = (url: string, token: string) =>
    fetch(`${url}/v1/messages`, { method: "POST", headers: { "x-api-key": token }, body: "{}" });
  let url = "";
  let token = "";
  for await (const ev of a.run(e.job)) {
    if (token !== "") continue;
    assert.equal(ev.type, "text");
    const env = e.childEnv();
    url = env.get("ANTHROPIC_BASE_URL")!;
    token = env.get("ANTHROPIC_API_KEY")!;
    const r = await call(url, token);
    assert.equal(r.status, 200);
    await r.text();
  }
  assert.deepEqual(seen, [KEY]);
  const after = await call(url, token);
  assert.equal(after.status, 401);
  assert.equal(await after.text(), "");
  assert.equal(seen.length, 1);
});

/** Адаптер с заглушкой и прокси, который запоминает выданные токены. */
function trackedAdapter(t: { after(fn: () => void | Promise<void>): void }, e: Env, mode: string) {
  const proxy = createClaudeApiProxy({ keyFile: e.keyFile, upstream: "http://127.0.0.1:9" });
  t.after(() => proxy.close());
  const issued: string[] = [];
  const realIssue = proxy.issue.bind(proxy);
  proxy.issue = () => {
    const tok = realIssue();
    issued.push(tok);
    return tok;
  };
  const a = createClaudeApiAdapter({ bin: e.bin, env: e.env(mode), keyFile: e.keyFile, proxy });
  // Без файла ключа прокси ответил бы 503 и на живой токен; ключ на месте — 401 значит «токен снят».
  const status = async (tok: string) => {
    const r = await fetch(`${await proxy.url()}/v1/messages`, { method: "POST", headers: { "x-api-key": tok }, body: "{}" });
    await r.text();
    return r.status;
  };
  return { a, issued, status };
}

test("claude-api run: исключение внутри запуска → токен снят (401)", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const { a, issued, status } = trackedAdapter(t, e, "ok");
  const it = (a.run(e.job) as AsyncGenerator<EngineEvent>)[Symbol.asyncIterator]();
  const first = await it.next();
  assert.equal(first.done, false);
  // Исключение возникает внутри цикла по событиям внутреннего движка (точка yield) и уходит из run.
  await assert.rejects(it.throw!(new Error("сбой в запуске")), /сбой в запуске/);
  assert.equal(issued.length, 1);
  assert.equal(await status(issued[0]!), 401);
});

test("claude-api run: потребитель прервал итератор (break) → токен снят (401)", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const { a, issued, status } = trackedAdapter(t, e, "ok");
  let live = 0;
  for await (const ev of a.run(e.job)) {
    assert.equal(ev.type, "text");
    // Пока запуск идёт, токен действует: прокси пропускает его к upstream (порт 9 закрыт → 502, не 401).
    live = await status(issued[0]!);
    break;
  }
  assert.equal(live, 502);
  assert.equal(issued.length, 1);
  assert.equal(await status(issued[0]!), 401);
});

test("readApiKey: ошибка close после чтения не уходит наружу — ключ возвращается", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const realOpen = fs.promises.open;
  let closed = 0;
  t.mock.method(fs.promises, "open", async (...args: Parameters<typeof realOpen>) => {
    const fh = await realOpen(...args);
    const realClose = fh.close.bind(fh);
    return Object.assign(fh, {
      close: async () => {
        closed++;
        await realClose();
        throw Object.assign(new Error("close"), { code: "EIO" });
      },
    });
  });
  assert.deepEqual(await readApiKey(e.keyFile), { key: KEY });
  assert.equal(closed, 1);
});

test("claude-api run: прокси не поднялся → end с причиной, CLI не запускается, ключа в тексте нет", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const proxy = createClaudeApiProxy({ keyFile: e.keyFile });
  proxy.url = () => Promise.reject(Object.assign(new Error(KEY), { code: "EADDRNOTAVAIL" }));
  const a = createClaudeApiAdapter({ bin: e.bin, env: e.env("ok"), keyFile: e.keyFile, proxy });
  const events = await collect(a.run(e.job));
  assert.deepEqual(events, [{ type: "end", exit_code: 1, error: "прокси claude-api не запустился: EADDRNOTAVAIL" }]);
  assert.equal(e.launched(), false);
});

test("claude-api run: отменённое задание → «остановлен» без чтения ключа и запуска", async (t) => {
  const e = setup(t);
  const a = e.adapter("ok");
  e.ac.abort();
  const events = await collect(a.run(e.job));
  assert.deepEqual(events, [{ type: "end", exit_code: null, error: "остановлен" }]);
  assert.equal(e.launched(), false);
});

test("claude-api: «Credit balance is too low» от CLI распознаётся как лимит claude-api", async (t) => {
  const e = setup(t);
  writeKey(e.keyFile, KEY, 0o600);
  const a = e.adapter("credit");
  const events = await collect(a.run(e.job));
  const end = events.at(-1);
  assert.ok(end && end.type === "end");
  assert.equal(end.exit_code, 1);
  assert.equal(end.error, "Credit balance is too low");
  assert.deepEqual(detectEngineLimit("claude-api", end.error!), { text: "Credit balance is too low", until: null });
});

test("detectEngineLimit claude-api: spend cap и usage limit — лимит, rate limit — нет", () => {
  assert.notEqual(detectEngineLimit("claude-api", "Workspace spend cap reached"), null);
  assert.notEqual(detectEngineLimit("claude-api", "You have hit your usage limit"), null);
  assert.equal(detectEngineLimit("claude-api", "rate limit exceeded, retry"), null);
});
