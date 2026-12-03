import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  chatSandboxRules,
  claudeProjectDirName,
  deniedPaths,
  probeSandbox,
  sandboxed,
  SANDBOX_EXEC,
  sandboxProfile,
} from "../src/engines/sandbox.ts";
import type { ChatIsolation } from "../src/engines/types.ts";
import { PROBE_TOOL, startMcpStub } from "./probe/mcp-stub.ts";

// SPR-59 проба: из песочницы хода чата виден 127.0.0.1 (нужно для MCP-моста). Без claude: профиль не закрывает сеть,
// а дочерний node внутри настоящего sandbox-exec с профилем хода читает ответ заглушки HTTP.

const PROBE = await probeSandbox();

function layout(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-mcp-probe-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "sheberhana-home");
  const chat = path.join(home, "chats", "chat-1");
  const kb = path.join(chat, "kb");
  const projects = path.join(root, "projects");
  const own = path.join(projects, "own");
  const other = path.join(projects, "other");
  const user = path.join(root, "user");
  for (const d of [kb, own, other, path.join(user, ".claude", "projects", claudeProjectDirName(own))]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const iso: ChatIsolation = { projectDir: own, otherProjects: [other], allow: [chat, kb] };
  return { home, user, own, iso };
}

test("профиль хода чата не содержит запрета сети: 127.0.0.1 из хода не закрыт", (t) => {
  const l = layout(t);
  const profile = sandboxProfile(deniedPaths(l.home, l.user), chatSandboxRules(l.home, l.user, l.iso));
  // профиль с правилами чата настоящий (не пустой), но слова network в нём нет — ни deny network*, ни remote ip
  assert.match(profile, /\(deny file-read\* file-write\* \(subpath /);
  assert.doesNotMatch(profile, /network/);
  // и профиль без чата (исполнитель) тоже не режет сеть
  assert.doesNotMatch(sandboxProfile(deniedPaths(l.home, l.user)), /network/);
});

test("ход чата через sandboxed(): профиль в команде — тот же, без запрета сети", { skip: PROBE !== "ok" ? `sandbox-exec: ${PROBE}` : false }, (t) => {
  const l = layout(t);
  const r = sandboxed(process.execPath, ["-v"], { home: l.home, env: process.env, cwd: l.own, userHome: l.user, chat: l.iso, inside: false });
  assert.equal(r.sandboxed, true);
  assert.equal(r.bin, SANDBOX_EXEC);
  assert.equal(r.args[0], "-p");
  assert.equal(r.args[1], sandboxProfile(deniedPaths(l.home, l.user), chatSandboxRules(l.home, l.user, l.iso)));
  assert.doesNotMatch(r.args[1] ?? "", /network/);
});

test("из песочницы хода чата дочерний node читает ответ заглушки на 127.0.0.1", async (t) => {
  if (PROBE === "missing") return t.skip("нет /usr/bin/sandbox-exec");
  if (PROBE === "nested") return t.skip("вложенная песочница недоступна (проверка уже в песочнице)");
  assert.equal(PROBE, "ok", `проба sandbox-exec: ${PROBE}`);
  const l = layout(t);
  const stub = await startMcpStub();
  t.after(() => stub.close());
  const code =
    `fetch(process.argv[1],{method:"POST",headers:{authorization:"Bearer probe-key","content-type":"application/json"},` +
    `body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})}).then(r=>r.text()).then(s=>{process.stdout.write(s)},` +
    `e=>{process.stderr.write("FETCH FAIL "+e+" "+(e&&e.cause));process.exit(3)})`;
  const run = sandboxed(process.execPath, ["-e", code, stub.url], {
    home: l.home,
    env: process.env,
    cwd: l.own,
    userHome: l.user,
    chat: l.iso,
    inside: false,
  });
  assert.equal(run.sandboxed, true);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["NODE_TEST_CONTEXT"];
  const child = spawn(run.bin, run.args, { cwd: l.own, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (s: string) => (out += s));
  child.stderr.on("data", (s: string) => (err += s));
  const exit = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(exit, 0, `stderr: ${err}`);
  const reply = JSON.parse(out) as { result: { tools: { name: string }[] } };
  assert.deepEqual(reply.result.tools.map((x) => x.name), [PROBE_TOOL]);
  // заглушка увидела запрос с заголовком из песочницы
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0]?.method, "tools/list");
  assert.equal(stub.calls[0]?.authorization, "Bearer probe-key");
});
