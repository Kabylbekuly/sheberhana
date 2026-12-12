import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { createAntigravityAdapter } from "../src/engines/antigravity.ts";
import { claudeStrictRun, createClaudeAdapter } from "../src/engines/claude.ts";
import { deniedPaths, SANDBOX_MARKER, sandboxProfile } from "../src/engines/sandbox.ts";
import { chatSandboxRules } from "../src/engines/sandbox-chat.ts";
import { SandboxModeError, setSandboxModeSource, strictProfile, strictRules } from "../src/engines/sandbox-strict.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runCheck } from "../src/runner/check.ts";

// Строгий профиль песочницы (SPR-62): проводка режима в claude, antigravity и проверку (часть engine-sandbox-strict.test.ts).

delete process.env[SANDBOX_MARKER];

function tmp(t: { after(fn: () => void): void }, base = os.tmpdir()): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, "sheber-strict-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Поддельный sandbox-exec: argv через NUL в файл рядом (кроме пробы probeSandbox), затем команда после `-p <профиль>`. */
function fakeSandbox(root: string): { exec: string; argv(): string[] } {
  const exec = path.join(root, "fake-sandbox-exec");
  const out = path.join(root, "argv");
  fs.writeFileSync(exec, `#!/bin/sh\n[ "$2" = "(version 1)(allow default)" ] || printf '%s\\0' "$@" > ${JSON.stringify(out)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  return { exec, argv: () => fs.readFileSync(out, "utf8").split("\0").slice(0, -1) };
}

/** Годный файл долгого токена Claude в SHEBERHANA_HOME (строгий запуск claude без него отказывает). */
function writeToken(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "claude-oauth-token"), "sk-ant-oat01-test\n", { mode: 0o600 });
}

async function drain(a: EngineAdapter, job: EngineJob): Promise<EngineEvent[]> {
  const evs: EngineEvent[] = [];
  for await (const e of a.run(job)) evs.push(e);
  return evs;
}

function jobIn(root: string): EngineJob {
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt, { recursive: true });
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const ok = () => Promise.resolve({ ok: true, message: "" });
  const taskFile = path.join(tasks, "T-1.md");
  fs.writeFileSync(taskFile, "# T\n");
  return {
    role: "worker", agent: "w1", taskId: "T-1", taskFile, cwd: wt, prompt: "p", maxTurns: 1, mainBranch: "main", allowedCommands: [],
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok }, signal: new AbortController().signal,
  };
}

test("проверка runCheck в strict: claude-home не открыт", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const dir = path.join(root, "wt");
  fs.mkdirSync(dir);
  const r = await runCheck(dir, "true", { home, sandboxExec: sbx.exec, sandboxInside: false, allowUnsandboxed: false, sandboxMode: "strict" });
  assert.equal(r.ok, true, r.output);
  assert.ok(sbx.argv()[1]!.includes("(deny file-write*)\n"));
  assert.ok(!sbx.argv()[1]!.includes("claude-home"));
});

test("claude: режим не прочитан — отказ запуска (end с ошибкой), claude не запускается", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const job = jobIn(root);
  const a = createClaudeAdapter({
    bin: "/usr/bin/true", env: { ...process.env, SHEBERHANA_HOME: path.join(root, "qhome") }, sandboxExec: sbx.exec,
    sandboxMode: () => {
      throw new SandboxModeError("[sheberhana] отказ запуска: режим песочницы (sandbox_mode) не прочитан — база закрыта");
    },
  });
  const evs = await drain(a, job);
  const end = evs.find((e) => e.type === "end");
  assert.ok(end && end.type === "end" && end.exit_code === 1 && /sandbox_mode/.test(end.error ?? ""), JSON.stringify(evs));
  assert.ok(!fs.existsSync(path.join(root, "argv")), "sandbox-exec не вызывался");
});


test("claude: режим берётся при каждом запуске — strict даёт строгий профиль, обратно legacy — прежний, без нового адаптера", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const job = jobIn(root);
  const env = { ...process.env, SHEBERHANA_HOME: home };
  writeToken(home);
  let mode: "legacy" | "strict" = "strict";
  const a = createClaudeAdapter({ bin: "/usr/bin/true", env, sandboxExec: sbx.exec, sandboxMode: () => mode });
  await drain(a, job);
  const strict = strictProfile(deniedPaths(home), strictRules(home, os.homedir(), claudeStrictRun(job, "strict", path.join(home, "claude-home"))!));
  assert.equal(sbx.argv()[1], strict);
  mode = "legacy";
  await drain(a, job);
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home)));
  // ход чата в strict — профиль чата, как прежде
  mode = "strict";
  const chat = { projectDir: job.cwd, otherProjects: [], allow: [] };
  await drain(a, { ...job, readOnly: true, noShell: true, chatIsolation: chat });
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home), chatSandboxRules(home, os.homedir(), chat)));
});

test("claude по умолчанию и antigravity: настройка через источник режима; antigravity остаётся на прежнем профиле", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const job = jobIn(root);
  const env = { ...process.env, SHEBERHANA_HOME: home };
  writeToken(home);
  t.after(setSandboxModeSource(() => "strict"));
  await drain(createClaudeAdapter({ bin: "/usr/bin/true", env, sandboxExec: sbx.exec }), job);
  assert.ok(sbx.argv()[1]!.includes("(deny file-write*)\n"), "claude — строгий");
  await drain(createAntigravityAdapter({ bin: "/usr/bin/true", env, sandboxExec: sbx.exec }), job);
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home)), "antigravity — прежний");
});

test("проверка runCheck: strict — строгий профиль на рабочую папку, legacy — прежний; режим на каждую проверку", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const dir = path.join(root, "wt");
  fs.mkdirSync(dir);
  let mode: "legacy" | "strict" = "strict";
  t.after(setSandboxModeSource(() => mode));
  const opts = { home, sandboxExec: sbx.exec, sandboxInside: false, allowUnsandboxed: false };
  const r1 = await runCheck(dir, "true", opts);
  assert.equal(r1.ok, true, r1.output);
  assert.equal(sbx.argv()[1], strictProfile(deniedPaths(home), strictRules(home, os.homedir(), { cwd: dir })));
  mode = "legacy";
  const r2 = await runCheck(dir, "true", opts);
  assert.equal(r2.ok, true, r2.output);
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home)));
  // явный режим в опциях сильнее настройки
  await runCheck(dir, "true", { ...opts, sandboxMode: "strict" });
  assert.ok(sbx.argv()[1]!.includes("(deny file-write*)\n"));
});
