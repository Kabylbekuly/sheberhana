import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngineEventSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { claudeProcessEnv, createClaudeAdapter } from "../src/engines/claude.ts";
import { createClaudeApiAdapter } from "../src/engines/claude-api.ts";
import { createClaudeApiProxy } from "../src/engines/claude-api-proxy.ts";
import {
  claudeTokenStatus,
  isTokenRejected,
  MAX_SECRET_BYTES,
  NO_TOKEN_ERROR,
  prepareClaudeHome,
  readClaudeToken,
  readSecretFile,
  TOKEN_WORDS,
  strictLoginEnv,
  TOKEN_REJECTED_ERROR,
} from "../src/engines/claude-login.ts";
import { claudeProjectDirName } from "../src/engines/sandbox-chat.ts";
import { SANDBOX_MARKER, SECRET_FILES } from "../src/engines/sandbox.ts";
import { setSandboxModeSource } from "../src/engines/sandbox-strict.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";

// Вход claude исполнителя под строгой песочницей (SPR-62): долгий токен из <SHEBERHANA_HOME>/claude-oauth-token и своя папка
// состояния <SHEBERHANA_HOME>/claude-home. Профиль под настоящим Seatbelt — в engine-sandbox-strict.test.ts.

delete process.env[SANDBOX_MARKER];

const TOKEN = "sk-ant-oat01-LONGtoken-0123456789";

function tmp(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-login-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeToken(home: string, content = `${TOKEN}\n`, mode = 0o600): string {
  fs.mkdirSync(home, { recursive: true });
  const f = path.join(home, "claude-oauth-token");
  fs.writeFileSync(f, content);
  fs.chmodSync(f, mode);
  return f;
}

// ---------- файл токена ----------

test("SECRET_FILES: файл долгого токена закрыт агенту в любом режиме", () => {
  assert.ok((SECRET_FILES as readonly string[]).includes("claude-oauth-token"));
});

test("readClaudeToken: нет файла, симлинк, права шире 0600, пустой — причина; годный — токен без перевода строки", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const f = path.join(home, "claude-oauth-token");
  fs.mkdirSync(home);
  assert.deepEqual(await readClaudeToken(home), {
    error: `нет файла токена ${f} — положите туда долгий токен Claude (\`claude setup-token\`, затем \`sheberhana claude-token\`) и выполните chmod 600 ${f}`,
  });
  const target = path.join(home, "real");
  fs.writeFileSync(target, TOKEN, { mode: 0o600 });
  fs.symlinkSync(target, f);
  assert.deepEqual(await readClaudeToken(home), { error: `${f} — символическая ссылка: положите токен в обычный файл` });
  fs.rmSync(f);
  for (const mode of [0o644, 0o640, 0o601]) {
    writeToken(home, TOKEN, mode);
    assert.deepEqual(await readClaudeToken(home), { error: `права файла токена шире 0600 — выполните chmod 600 ${f}` }, mode.toString(8));
  }
  writeToken(home, "  \n");
  assert.match((await readClaudeToken(home) as { error: string }).error, /^файл токена .* пуст — положите туда долгий токен Claude/);
  writeToken(home);
  assert.deepEqual(await readClaudeToken(home), { token: TOKEN });
  writeToken(home, TOKEN, 0o400);
  assert.deepEqual(await readClaudeToken(home), { token: TOKEN });
  fs.rmSync(f);
  fs.mkdirSync(f);
  assert.deepEqual(await readClaudeToken(home), { error: `${f} — не файл токена` });
});

test("claudeTokenStatus: годный — ok и дата файла, без токена; негодный — ok false и причина", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const none = await claudeTokenStatus(home);
  assert.equal(none.ok, false);
  assert.match(none.reason ?? "", /нет файла токена/);
  const f = writeToken(home);
  const when = new Date(2026, 11, 3, 21, 5, 7);
  fs.utimesSync(f, when, when);
  const st = await claudeTokenStatus(home);
  assert.deepEqual(st, { ok: true, set_at: "2026-12-03 21:05:07" });
  assert.ok(!JSON.stringify(st).includes(TOKEN));
});

test("strictLoginEnv: по подписке — токен и папка состояния; по ключу API — только папка; без токена — отказ с причиной", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const no = await strictLoginEnv(home, "subscription");
  assert.ok("error" in no);
  assert.ok(no.error.startsWith(`${NO_TOKEN_ERROR}: нет файла токена`), no.error);
  assert.deepEqual(await strictLoginEnv(home, "api"), { env: { CLAUDE_CONFIG_DIR: path.join(home, "claude-home") } });
  writeToken(home);
  assert.deepEqual(await strictLoginEnv(home, "subscription"), {
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, CLAUDE_CONFIG_DIR: path.join(home, "claude-home") },
    secret: TOKEN,
  });
  assert.deepEqual(await strictLoginEnv(home, "subscription", "/x/probe-home"), {
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, CLAUDE_CONFIG_DIR: "/x/probe-home" },
    secret: TOKEN,
  });
});

test("prepareClaudeHome: создаёт projects/<своя папка>, повторный вызов не падает", async (t) => {
  const root = tmp(t);
  const ch = path.join(root, "claude-home");
  const own = await prepareClaudeHome(ch, "/Users/a/b-wt/T-1");
  assert.equal(own, path.join(ch, "projects", claudeProjectDirName("/Users/a/b-wt/T-1")));
  assert.ok(fs.statSync(own).isDirectory());
  assert.equal(await prepareClaudeHome(ch, "/Users/a/b-wt/T-1"), own);
});

test("isTokenRejected: только 401 вместе с «OAuth access token is invalid»", () => {
  assert.equal(isTokenRejected("Failed to authenticate. API Error: 401 OAuth access token is invalid."), true);
  assert.equal(isTokenRejected("API Error: 401 Unauthorized"), false);
  assert.equal(isTokenRejected("OAuth access token is invalid"), false);
  assert.equal(isTokenRejected("API Error: 4010 OAuth access token is invalid"), false);
});

// ---------- адаптеры ----------

// Заглушка claude: окружение — в файл; ok — токен в тексте, шаге и stderr, затем result; reject — ответ 401 как у CLI.
const STUB = `#!/usr/bin/env bash
env > "$STUB_ENV"
case "$STUB_MODE" in
  ok)
    echo "plain $CLAUDE_CODE_OAUTH_TOKEN"
    echo "{\\"type\\":\\"assistant\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"t=$CLAUDE_CODE_OAUTH_TOKEN\\"},{\\"type\\":\\"tool_use\\",\\"name\\":\\"Bash\\",\\"input\\":{\\"command\\":\\"echo $CLAUDE_CODE_OAUTH_TOKEN\\"}}]}}"
    echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"num_turns\\":1,\\"result\\":\\"ok\\",\\"usage\\":{}}"
    ;;
  fail) echo "boom $CLAUDE_CODE_OAUTH_TOKEN" >&2; exit 1 ;;
  rejecterr) echo "Failed to authenticate. API Error: 401 OAuth access token is invalid." >&2; exit 1 ;;
  reject)
    echo '{"type":"result","subtype":"success","is_error":true,"result":"Failed to authenticate. API Error: 401 OAuth access token is invalid."}'
    exit 1 ;;
esac
`;

interface Env {
  root: string;
  home: string;
  bin: string;
  exec: string;
  job: EngineJob;
  env(mode: string): NodeJS.ProcessEnv;
  childEnv(): Map<string, string>;
  launched(): boolean;
  profile(): string;
}

function setup(t: { after(fn: () => void | Promise<void>): void }): Env {
  const root = tmp(t);
  const home = path.join(root, "qhome");
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  // поддельный sandbox-exec: профиль — в файл (кроме пробы), затем команда после `-p <профиль>`
  const exec = path.join(root, "fake-sandbox-exec");
  const prof = path.join(root, "profile");
  fs.writeFileSync(exec, `#!/bin/sh\n[ "$2" = "(version 1)(allow default)" ] || printf '%s' "$2" > ${JSON.stringify(prof)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt);
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks);
  const taskFile = path.join(tasks, "T-1.md");
  fs.writeFileSync(taskFile, "# T\n");
  const ok = () => Promise.resolve({ ok: true, message: "" });
  const job: EngineJob = {
    role: "worker", agent: "w1", taskId: "T-1", taskFile, cwd: wt, prompt: "p", maxTurns: 1, mainBranch: "main", allowedCommands: [],
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok }, signal: new AbortController().signal,
  };
  const envFile = path.join(root, "env");
  return {
    root, home, bin, exec, job,
    env: (mode) => ({ ...process.env, SHEBERHANA_HOME: home, STUB_MODE: mode, STUB_ENV: envFile, CLAUDE_CODE_OAUTH_TOKEN: "service-oauth", CLAUDE_CONFIG_DIR: "/service/cfg" }),
    launched: () => fs.existsSync(envFile),
    childEnv: () => {
      const m = new Map<string, string>();
      for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
        const i = line.indexOf("=");
        if (i > 0) m.set(line.slice(0, i), line.slice(i + 1));
      }
      return m;
    },
    profile: () => fs.readFileSync(prof, "utf8"),
  };
}

async function collect(a: EngineAdapter, job: EngineJob): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of a.run(job)) out.push(EngineEventSchema.parse(e));
  return out;
}

const endOf = (evs: EngineEvent[]) => {
  const e = evs.find((x) => x.type === "end");
  assert.ok(e && e.type === "end", JSON.stringify(evs));
  return e;
};

test("claude strict: CLAUDE_CODE_OAUTH_TOKEN из файла и CLAUDE_CONFIG_DIR = claude-home; токен вычищен из событий; папка проекта создана", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const a = createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => "strict" });
  const evs = await collect(a, e.job);
  const env = e.childEnv();
  assert.equal(env.get("CLAUDE_CODE_OAUTH_TOKEN"), TOKEN);
  assert.equal(env.get("CLAUDE_CONFIG_DIR"), path.join(e.home, "claude-home"));
  assert.ok(env.get("SHEBER_BOARD_TOKEN"), "доска на месте");
  assert.ok(fs.statSync(path.join(e.home, "claude-home", "projects", claudeProjectDirName(e.job.cwd))).isDirectory());
  assert.equal(endOf(evs).exit_code, 0);
  assert.ok(!JSON.stringify(evs).includes(TOKEN), JSON.stringify(evs));
  assert.ok(evs.some((x) => x.type === "text" && x.text === "plain ***"));
  // профиль открывает claude-home и свою папку проекта
  assert.ok(e.profile().includes(`(allow file-read* file-write* (subpath "${path.join(e.home, "claude-home", "projects", claudeProjectDirName(e.job.cwd))}"))`));
});

test("claude strict: токен из файла не попадает в ошибку (stderr)", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const evs = await collect(createClaudeAdapter({ bin: e.bin, env: e.env("fail"), sandboxExec: e.exec, sandboxMode: () => "strict" }), e.job);
  const end = endOf(evs);
  assert.equal(end.exit_code, 1);
  assert.equal(end.error, "boom ***");
});

test("claude strict без годного токена: отказ до запуска, с причиной разбора файла; связка ключей не используется", async (t) => {
  const e = setup(t);
  const a = createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => "strict" });
  let end = endOf(await collect(a, e.job));
  assert.equal(end.exit_code, 1);
  assert.ok(end.error?.startsWith(`${NO_TOKEN_ERROR}: нет файла токена`), end.error);
  assert.equal(e.launched(), false, "claude не запускался");
  writeToken(e.home, TOKEN, 0o644);
  end = endOf(await collect(a, e.job));
  assert.match(end.error ?? "", /строгая песочница: нет долгого токена Claude — выполните `claude setup-token` и `sheberhana claude-token`: права файла токена шире 0600/);
  assert.equal(e.launched(), false);
});

test("claude strict: ответ 401 «OAuth access token is invalid» — понятный текст про новый токен", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const end = endOf(await collect(createClaudeAdapter({ bin: e.bin, env: e.env("reject"), sandboxExec: e.exec, sandboxMode: () => "strict" }), e.job));
  assert.equal(end.exit_code, 1);
  assert.ok(end.error?.startsWith(TOKEN_REJECTED_ERROR), end.error);
  assert.match(end.error ?? "", /401 OAuth access token is invalid/);
});

test("claude legacy: тот же ответ 401 текст не подменяет; окружение прежнее (без своей папки и файла токена)", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const base = e.env("reject");
  const a = createClaudeAdapter({ bin: e.bin, env: base, sandboxExec: e.exec, sandboxMode: () => "legacy" });
  const end = endOf(await collect(a, e.job));
  assert.equal(end.error, "Failed to authenticate. API Error: 401 OAuth access token is invalid.");
  const env = e.childEnv();
  const board = { SHEBER_BOARD_URL: env.get("SHEBER_BOARD_URL")!, SHEBER_BOARD_TOKEN: env.get("SHEBER_BOARD_TOKEN")! };
  // окружение = прежнее claudeProcessEnv(сервис, доска): переменные сервиса как есть (и CLAUDE_* сервиса)
  const want = claudeProcessEnv(base, board);
  for (const [k, v] of Object.entries(want)) if (k !== "_" && k !== "SHLVL" && k !== "PWD" && k !== "OLDPWD") assert.equal(env.get(k), v, k);
  assert.equal(env.get("CLAUDE_CODE_OAUTH_TOKEN"), "service-oauth");
  assert.equal(env.get("CLAUDE_CONFIG_DIR"), "/service/cfg");
  assert.equal(fs.existsSync(path.join(e.home, "claude-home")), false);
});

test("ход чата в strict: вход и окружение прежние (без токена из файла и claude-home), профиль — чата", async (t) => {
  const e = setup(t);
  const job: EngineJob = { ...e.job, readOnly: true, noShell: true, chatIsolation: { projectDir: e.job.cwd, otherProjects: [], allow: [] } };
  const end = endOf(await collect(createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => "strict" }), job));
  assert.equal(end.exit_code, 0, end.error);
  assert.equal(e.childEnv().get("CLAUDE_CONFIG_DIR"), "/service/cfg");
  assert.equal(e.childEnv().get("CLAUDE_CODE_OAUTH_TOKEN"), "service-oauth");
  assert.ok(!e.profile().includes("(deny file-write*)\n"), "профиль чата, не строгий");
});

test("claude-api strict: своя папка состояния, токена OAuth в окружении нет, файл токена не нужен", async (t) => {
  const e = setup(t);
  const keyFile = path.join(e.root, "anthropic-key");
  fs.writeFileSync(keyFile, "sk-ant-api03-K", { mode: 0o600 });
  const proxy = createClaudeApiProxy({ keyFile, upstream: "http://127.0.0.1:9" });
  t.after(() => proxy.close());
  // claude-api не задаёт режим сам: внутренний адаптер читает настройку (currentSandboxMode)
  t.after(setSandboxModeSource(() => "strict"));
  const a = createClaudeApiAdapter({ bin: e.bin, env: e.env("ok"), keyFile, proxy, sandboxExec: e.exec });
  const end = endOf(await collect(a, e.job));
  assert.equal(end.exit_code, 0, end.error);
  const env = e.childEnv();
  assert.equal(env.get("CLAUDE_CONFIG_DIR"), path.join(e.home, "claude-home"));
  assert.equal(env.has("CLAUDE_CODE_OAUTH_TOKEN"), false);
  assert.ok(env.get("ANTHROPIC_BASE_URL")?.startsWith("http://127.0.0.1:"));
  assert.ok(e.profile().includes("(deny file-write*)\n"), "строгий профиль");
});

// ---------- замечания линз, возврат 1 ----------

test("readClaudeToken: файл больше предела размера — отказ до чтения; FIFO — «не файл», без зависания", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const f = writeToken(home, "x".repeat(MAX_SECRET_BYTES + 1));
  assert.deepEqual(await readClaudeToken(home), { error: `файл токена ${f} больше ${MAX_SECRET_BYTES} байт — это не токен` });
  // ровно предел — читается
  writeToken(home, "y".repeat(MAX_SECRET_BYTES));
  assert.deepEqual(await readClaudeToken(home), { token: "y".repeat(MAX_SECRET_BYTES) });
  fs.rmSync(f);
  execFileSync("mkfifo", [f]);
  assert.deepEqual(await readClaudeToken(home), { error: `${f} — не файл токена` });
});

test("readSecretFile: ветки после open — симлинк в гонке (ELOOP), прочая ошибка open, не обычный файл по fstat", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const f = writeToken(home);
  const real = fsp.open;
  // lstat видит обычный файл, а open отвечает иначе — как при подмене файла между проверкой и открытием
  t.mock.method(fsp, "open", async (p: string, ...rest: unknown[]) => {
    if (p === f) throw Object.assign(new Error("loop"), { code: "ELOOP" });
    return (real as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  });
  assert.deepEqual(await readSecretFile(f, TOKEN_WORDS), { error: `${f} — символическая ссылка: положите токен в обычный файл` });
  t.mock.restoreAll();
  t.mock.method(fsp, "open", async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  assert.deepEqual(await readSecretFile(f, TOKEN_WORDS), { error: `файл токена ${f} не читается: EACCES` });
  t.mock.restoreAll();
  let closed = false;
  t.mock.method(fsp, "open", async () => ({
    stat: async () => ({ isFile: () => false, mode: 0o600, size: 1 }),
    readFile: async () => "x",
    close: async () => {
      closed = true;
    },
  }));
  assert.deepEqual(await readSecretFile(f, TOKEN_WORDS), { error: `${f} — не файл токена` });
  assert.equal(closed, true, "дескриптор закрыт");
});

test("claudeTokenStatus: stat упал после успешного чтения — ok без set_at", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const f = writeToken(home);
  const real = fsp.stat;
  t.mock.method(fsp, "stat", async (p: string, ...rest: unknown[]) => {
    if (p === f) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return (real as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  });
  assert.deepEqual(await claudeTokenStatus(home), { ok: true });
});

test("claude strict: ответ 401 только в stderr — тоже «токен не принят»", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const end = endOf(await collect(createClaudeAdapter({ bin: e.bin, env: e.env("rejecterr"), sandboxExec: e.exec, sandboxMode: () => "strict" }), e.job));
  assert.equal(end.exit_code, 1);
  assert.ok(end.error?.startsWith(TOKEN_REJECTED_ERROR), end.error);
});

test("claude strict: папка состояния не создана — отказ с причиной, claude не запускался", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  // на месте claude-home — обычный файл: папку внутри него не создать
  fs.writeFileSync(path.join(e.home, "claude-home"), "x");
  const end = endOf(await collect(createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => "strict" }), e.job));
  assert.equal(end.exit_code, 1);
  assert.match(end.error ?? "", /^папка состояния claude .*claude-home не создана: (ENOTDIR|EEXIST)/);
  assert.equal(e.launched(), false);
});

test("claude strict без sandbox-exec при SHEBERHANA_ALLOW_UNSANDBOXED=1: отказ, claude не запущен, токен не ушёл в процесс", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const env = { ...e.env("ok"), SHEBERHANA_ALLOW_UNSANDBOXED: "1" };
  const missing = path.join(e.root, "no-sandbox-exec");
  const end = endOf(await collect(createClaudeAdapter({ bin: e.bin, env, sandboxExec: missing, sandboxMode: () => "strict" }), e.job));
  assert.equal(end.exit_code, 1);
  assert.match(end.error ?? "", /строгая песочница не применена/);
  assert.equal(e.launched(), false, "claude не запускался");
  // legacy с тем же разрешением — запускается без песочницы, как раньше
  const legacy = endOf(await collect(createClaudeAdapter({ bin: e.bin, env, sandboxExec: missing, sandboxMode: () => "legacy" }), e.job));
  assert.equal(legacy.exit_code, 0, legacy.error);
  assert.equal(e.childEnv().get("CLAUDE_CODE_OAUTH_TOKEN"), "service-oauth");
});

// ---------- аккаунты (SPR-81): два запуска со своими токенами и папками состояния ----------

const TOKEN_A = "sk-ant-oat01-ACCOUNT-A-token-111";
const TOKEN_B = "sk-ant-oat01-ACCOUNT-B-token-222";

function addAccounts(home: string, ids: string[]): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify(ids.map((id) => ({ engine: "claude", id, label: id, enabled: true }))));
}

function writeAccountToken(home: string, id: string, token: string, mode = 0o600): string {
  const dir = path.join(home, "accounts", "claude", id);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "claude-oauth-token");
  fs.writeFileSync(f, `${token}\n`);
  fs.chmodSync(f, mode);
  return f;
}

/** Окружение заглушки со своим файлом env: два запуска рядом не пишут в один файл. */
function envOf(e: Env, tag: string): { env: NodeJS.ProcessEnv; read(): Map<string, string> } {
  const file = path.join(e.root, `env-${tag}`);
  const m = e.env("ok");
  return {
    env: { ...m, STUB_ENV: file },
    read: () => new Map(fs.readFileSync(file, "utf8").split("\n").filter((l) => l.indexOf("=") > 0).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])),
  };
}

for (const mode of ["strict", "legacy"] as const) {
  test(`claude ${mode}: два параллельных запуска A и B — свои CLAUDE_CONFIG_DIR и токены, токены вычищены из событий, default не тронут`, async (t) => {
    const e = setup(t);
    addAccounts(e.home, ["a", "b"]);
    writeToken(e.home, TOKEN);
    writeAccountToken(e.home, "a", TOKEN_A);
    writeAccountToken(e.home, "b", TOKEN_B);
    const ea = envOf(e, "a");
    const eb = envOf(e, "b");
    const ed = envOf(e, "d");
    const mk = (x: ReturnType<typeof envOf>) => createClaudeAdapter({ bin: e.bin, env: x.env, sandboxExec: e.exec, sandboxMode: () => mode });
    const [ra, rb, rd] = await Promise.all([
      collect(mk(ea), { ...e.job, accountId: "a" }),
      collect(mk(eb), { ...e.job, accountId: "b" }),
      collect(mk(ed), e.job),
    ]);
    const stateOf = (id: string) => path.join(e.home, "accounts", "claude", id, "state");
    assert.equal(ea.read().get("CLAUDE_CODE_OAUTH_TOKEN"), TOKEN_A);
    assert.equal(ea.read().get("CLAUDE_CONFIG_DIR"), stateOf("a"));
    assert.equal(eb.read().get("CLAUDE_CODE_OAUTH_TOKEN"), TOKEN_B);
    assert.equal(eb.read().get("CLAUDE_CONFIG_DIR"), stateOf("b"));
    if (mode === "strict") {
      assert.equal(ed.read().get("CLAUDE_CODE_OAUTH_TOKEN"), TOKEN);
      assert.equal(ed.read().get("CLAUDE_CONFIG_DIR"), path.join(e.home, "claude-home"));
      assert.ok(fs.statSync(path.join(stateOf("a"), "projects", claudeProjectDirName(e.job.cwd))).isDirectory());
    } else {
      assert.equal(ed.read().get("CLAUDE_CODE_OAUTH_TOKEN"), "service-oauth", "default без account_id — окружение сервиса, как раньше");
      assert.ok(fs.statSync(stateOf("b")).isDirectory());
    }
    for (const [evs, own, other] of [[ra, TOKEN_A, TOKEN_B], [rb, TOKEN_B, TOKEN_A]] as const) {
      assert.equal(endOf(evs).exit_code, 0);
      const text = JSON.stringify(evs);
      assert.ok(!text.includes(own) && !text.includes(other), text);
      assert.ok(evs.some((x) => x.type === "text" && x.text === "plain ***"));
    }
    assert.equal(endOf(rd).exit_code, 0);
    assert.equal(fs.readFileSync(path.join(e.home, "claude-oauth-token"), "utf8"), TOKEN, "токен default не переписан");
    assert.equal(fs.existsSync(path.join(e.home, "claude-home")), mode === "strict", "default-состояние создаёт только его запуск");
    if (mode === "strict") {
      // профиль A: открыто своё состояние, а accounts закрыт целиком (чужие состояния) и токены закрыты литералами
      const prof = e.profile();
      assert.ok(prof.includes(`(subpath "${path.join(e.home, "accounts")}")`), "accounts закрыт целиком");
    }
  });

  test(`claude ${mode}: токена B нет — B не запускается, токен A и вход default не подставляются`, async (t) => {
    const e = setup(t);
    addAccounts(e.home, ["a", "b"]);
    writeToken(e.home, TOKEN);
    writeAccountToken(e.home, "a", TOKEN_A);
    const a = createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => mode });
    const end = endOf(await collect(a, { ...e.job, accountId: "b" }));
    assert.equal(end.exit_code, 1);
    assert.match(end.error ?? "", /^нет входа аккаунта Claude claude\/b: вход выполняет владелец вручную .*: нет файла токена .*accounts\/claude\/b\/claude-oauth-token/);
    assert.ok(!(end.error ?? "").includes(TOKEN_A) && !(end.error ?? "").includes(TOKEN));
    assert.equal(e.launched(), false, "claude не запускался");
    // права шире 0600 — тоже отказ без запуска
    writeAccountToken(e.home, "b", TOKEN_B, 0o644);
    assert.match(endOf(await collect(a, { ...e.job, accountId: "b" })).error ?? "", /права файла токена шире 0600/);
    assert.equal(e.launched(), false);
  });
}

test("claude: неизвестный аккаунт и аккаунт при сломанном accounts.json — отказ, default не подставляется; ход чата на аккаунте не поддержан", async (t) => {
  const e = setup(t);
  writeToken(e.home);
  const a = createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => "strict" });
  assert.match(endOf(await collect(a, { ...e.job, accountId: "ghost" })).error ?? "", /неизвестный аккаунт claude\/ghost/);
  fs.writeFileSync(path.join(e.home, "accounts.json"), "{ не json");
  assert.match(endOf(await collect(a, { ...e.job, accountId: "ghost" })).error ?? "", /accounts\.json: не JSON/);
  assert.equal(e.launched(), false);
  addAccounts(e.home, ["a"]);
  writeAccountToken(e.home, "a", TOKEN_A);
  const chat = { ...e.job, accountId: "a", chatIsolation: { cwd: e.job.cwd, projects: [] } } as unknown as EngineJob;
  assert.match(endOf(await collect(a, chat)).error ?? "", /ход чата на аккаунте claude\/a не поддержан/);
  assert.equal(e.launched(), false);
});

test("claude-api: account_id игнорируется — прежний режим, токена OAuth в окружении нет", async (t) => {
  const e = setup(t);
  addAccounts(e.home, ["a"]);
  writeAccountToken(e.home, "a", TOKEN_A);
  const a = createClaudeAdapter({ bin: e.bin, env: e.env("ok"), sandboxExec: e.exec, sandboxMode: () => "strict", login: "api", name: "claude-api" });
  assert.equal(endOf(await collect(a, { ...e.job, accountId: "a" })).exit_code, 0);
  assert.equal(e.childEnv().get("CLAUDE_CONFIG_DIR"), path.join(e.home, "claude-home"));
  assert.ok(!JSON.stringify([...e.childEnv()]).includes(TOKEN_A));
});

test("strictLoginEnv: токен аккаунта из своего файла; ошибка называет аккаунт, а не команды default", async (t) => {
  const home = path.join(tmp(t), "qhome");
  const f = writeAccountToken(home, "a", TOKEN_A);
  assert.deepEqual(await strictLoginEnv(home, "subscription", "/x/state", f, "claude/a"), {
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A, CLAUDE_CONFIG_DIR: "/x/state" }, secret: TOKEN_A,
  });
  fs.rmSync(f);
  const r = await strictLoginEnv(home, "subscription", "/x/state", f, "claude/a");
  assert.ok("error" in r && r.error.startsWith("нет входа аккаунта Claude claude/a") && !r.error.includes("claude setup-token` и"));
});
