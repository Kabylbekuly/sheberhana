import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAgyHelp,
  parseClaudeAuthStatus,
  parseCodexAuthFile,
  parseCodexLoginStatus,
  probeEngineAuth,
  type AuthDeps,
  type AuthEngine,
  type RunOutcome,
} from "../src/quota/plan-auth.ts";

const SECRET = "sk-SECRET-TOKEN-123";

function deps(run: (bin: string, args: string[]) => Promise<RunOutcome>, files: Record<string, string> = {}, timeoutMs = 1000): AuthDeps {
  return {
    run,
    readText: async (p) => files[p] ?? null,
    homeDir: "/home/x",
    timeoutMs,
  };
}
const ok = (output: string, code = 0) => async () => ({ code, output });
const enoent = async (): Promise<RunOutcome> => {
  throw Object.assign(new Error("spawn"), { code: "ENOENT" });
};
const crash = async (): Promise<RunOutcome> => {
  throw new Error(`boom ${SECRET}`);
};
const hang = () => new Promise<RunOutcome>(() => {});

test("разборщики: claude, codex, agy", () => {
  assert.equal(parseClaudeAuthStatus('{"loggedIn": true, "email": "a@b"}'), true);
  assert.equal(parseClaudeAuthStatus('{"loggedIn": false}'), false);
  assert.equal(parseClaudeAuthStatus("garbage"), null);
  assert.equal(parseClaudeAuthStatus('{"x":1}'), null);
  assert.equal(parseCodexLoginStatus("Logged in using ChatGPT"), true);
  assert.equal(parseCodexLoginStatus("Not logged in"), false);
  assert.equal(parseCodexLoginStatus("Error checking login status: Operation not permitted"), null);
  assert.equal(parseCodexAuthFile(`{"tokens":{"access_token":"${SECRET}"}}`), true);
  assert.equal(parseCodexAuthFile('{"OPENAI_API_KEY":null,"tokens":{}}'), false);
  assert.equal(parseCodexAuthFile("not json"), null);
  assert.equal(parseAgyHelp("Usage: agy", 0), true);
  assert.equal(parseAgyHelp("", 0), false);
  assert.equal(parseAgyHelp("Usage", 1), false);
});

test("claude: вошёл / не вошёл / нет CLI / сбой / таймаут", async () => {
  assert.deepEqual(await probeEngineAuth("claude", deps(ok('{"loggedIn":true}'))), { installed: true, signedIn: true });
  const out = await probeEngineAuth("claude", deps(ok('{"loggedIn":false}', 1)));
  assert.equal(out.installed, true);
  assert.equal(out.signedIn, false);
  assert.equal((await probeEngineAuth("claude", deps(enoent))).installed, false);
  assert.equal((await probeEngineAuth("claude", deps(crash))).signedIn, null);
  assert.equal((await probeEngineAuth("claude", deps(ok("не JSON")))).signedIn, null);
  const t = await probeEngineAuth("claude", deps(hang, {}, 20));
  assert.deepEqual([t.installed, t.signedIn], [true, null]);
});

test("codex: команда, запасной файл, нет CLI, сбой, таймаут", async () => {
  assert.equal((await probeEngineAuth("codex", deps(ok("Logged in using ChatGPT")))).signedIn, true);
  assert.equal((await probeEngineAuth("codex", deps(ok("Not logged in", 1)))).signedIn, false);
  assert.equal((await probeEngineAuth("codex", deps(enoent))).installed, false);
  const file = { "/home/x/.codex/auth.json": `{"tokens":{"access_token":"${SECRET}"}}` };
  // команда не ответила → файл с токенами
  assert.equal((await probeEngineAuth("codex", deps(ok("Error checking login status: denied", 1), file))).signedIn, true);
  assert.equal((await probeEngineAuth("codex", deps(crash, file))).signedIn, true);
  // ни команды, ни файла
  assert.equal((await probeEngineAuth("codex", deps(crash))).signedIn, null);
  assert.equal((await probeEngineAuth("codex", deps(hang, {}, 20))).signedIn, null);
});

test("qwen: вошёл / не вошёл / нет CLI / сбой / таймаут", async () => {
  assert.equal((await probeEngineAuth("qwen", deps(ok("Available models:\nqwen4-max\n")))).signedIn, true);
  assert.equal((await probeEngineAuth("qwen", deps(ok("Warning: no models available.\n")))).signedIn, false);
  assert.equal((await probeEngineAuth("qwen", deps(enoent))).installed, false);
  assert.equal((await probeEngineAuth("qwen", deps(crash))).signedIn, null);
  assert.equal((await probeEngineAuth("qwen", deps(hang, {}, 20))).signedIn, null);
});

test("antigravity: CLI есть — вход null; нет CLI; сбой; таймаут", async () => {
  const a = await probeEngineAuth("antigravity", deps(ok("Usage: agy [options]")));
  assert.deepEqual([a.installed, a.signedIn], [true, null]);
  assert.equal((await probeEngineAuth("antigravity", deps(enoent))).installed, false);
  assert.equal((await probeEngineAuth("antigravity", deps(crash))).signedIn, null);
  assert.equal((await probeEngineAuth("antigravity", deps(ok("", 1)))).signedIn, null);
  assert.equal((await probeEngineAuth("antigravity", deps(hang, {}, 20))).signedIn, null);
});

test("токен и пути учётных данных не попадают в результат", async () => {
  const file = { "/home/x/.codex/auth.json": `{"tokens":{"access_token":"${SECRET}"}}` };
  const cases: Array<[AuthEngine, AuthDeps]> = [
    ["codex", deps(ok(`Error ${SECRET}`, 1), file)],
    ["codex", deps(crash, file)],
    ["claude", deps(crash)],
    ["claude", deps(ok(`{"loggedIn":false,"token":"${SECRET}"}`))],
    ["qwen", deps(crash)],
    ["antigravity", deps(ok(`Usage ${SECRET}`))],
  ];
  for (const [engine, d] of cases) {
    const json = JSON.stringify(await probeEngineAuth(engine, d));
    assert.ok(!json.includes(SECRET), `${engine}: токен в результате`);
    assert.ok(!json.includes("auth.json") && !json.includes("/home/x"), `${engine}: путь в результате`);
  }
});
