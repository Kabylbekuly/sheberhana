import { test } from "node:test";
import assert from "node:assert/strict";
import { LABEL, buildPlist, launchctl, parsePrint, plistPath, servicePath } from "./launchd.ts";

const base = {
  node: "/opt/node/bin/node",
  appDir: "/Users/u/sheberhana/app",
  log: "/Users/u/.sheberhana/server.log",
  path: "/opt/node/bin:/usr/bin:/bin",
};

test("plist: путь в LaunchAgents", () => {
  assert.equal(plistPath("/Users/u"), "/Users/u/Library/LaunchAgents/dev.sheberhana.service.plist");
  assert.equal(LABEL, "dev.sheberhana.service");
});

test("plist: node и main.ts абсолютными путями, папка сервиса, лог, RunAtLoad, KeepAlive только при падении", () => {
  const p = buildPlist(base);
  assert.match(p, /<key>Label<\/key>\s*<string>dev\.sheberhana\.service<\/string>/);
  assert.match(
    p,
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/Users\/u\/sheberhana\/app\/server\/src\/main\.ts<\/string>\s*<\/array>/,
  );
  assert.match(p, /<key>WorkingDirectory<\/key>\s*<string>\/Users\/u\/sheberhana\/app\/server<\/string>/);
  assert.match(p, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(p, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(p, /<key>StandardOutPath<\/key>\s*<string>\/Users\/u\/\.sheberhana\/server\.log<\/string>/);
  assert.match(p, /<key>StandardErrorPath<\/key>\s*<string>\/Users\/u\/\.sheberhana\/server\.log<\/string>/);
  assert.match(p, /<key>NODE_USE_SYSTEM_CA<\/key>\s*<string>1<\/string>/);
  assert.match(p, /<key>PATH<\/key>\s*<string>\/opt\/node\/bin:\/usr\/bin:\/bin<\/string>/);
  assert.doesNotMatch(p, /SHEBERHANA_PORT/);
});

test("plist: свои переменные добавляются, спецсимволы экранируются", () => {
  const p = buildPlist({ ...base, appDir: "/Users/u/a&b <x>/app", env: { SHEBERHANA_PORT: "4400" } });
  assert.match(p, /<key>SHEBERHANA_PORT<\/key>\s*<string>4400<\/string>/);
  assert.ok(p.includes("/Users/u/a&amp;b &lt;x&gt;/app/server"));
  assert.ok(!p.includes("a&b"));
});

test("plist: одинаковые входные данные — одинаковый текст (повторная установка ничего не меняет)", () => {
  assert.equal(buildPlist({ ...base, env: { B: "2", A: "1" } }), buildPlist({ ...base, env: { A: "1", B: "2" } }));
});

test("PATH службы: каталог node первым, PATH установки, обычные каталоги, без повторов и относительных", () => {
  const p = servicePath("/opt/node/bin/node", "/Users/u/.local/bin:.:/usr/bin:/opt/node/bin", "/Users/u").split(":");
  assert.equal(p[0], "/opt/node/bin");
  assert.equal(p[1], "/Users/u/.local/bin");
  assert.ok(p.includes("/opt/homebrew/bin"));
  assert.ok(p.includes("/usr/bin"));
  assert.ok(!p.includes("."));
  assert.equal(new Set(p).size, p.length);
  assert.equal(servicePath("/n/bin/node", undefined, "/h").split(":")[0], "/n/bin");
});

test("launchctl: bootstrap, bootout, kickstart, print в домене gui/<uid>", () => {
  assert.deepEqual(launchctl.bootstrap(501, "/p.plist"), ["bootstrap", "gui/501", "/p.plist"]);
  assert.deepEqual(launchctl.bootout(501), ["bootout", "gui/501/dev.sheberhana.service"]);
  assert.deepEqual(launchctl.kickstart(501), ["kickstart", "gui/501/dev.sheberhana.service"]);
  assert.deepEqual(launchctl.kickstart(501, true), ["kickstart", "-k", "gui/501/dev.sheberhana.service"]);
  assert.deepEqual(launchctl.print(501), ["print", "gui/501/dev.sheberhana.service"]);
});

test("разбор launchctl print: не загружена, работает с pid, загружена без процесса", () => {
  assert.deepEqual(parsePrint(113, "Could not find service"), { loaded: false, running: false });
  assert.deepEqual(parsePrint(0, "gui/501/dev.sheberhana.service = {\n\tstate = running\n\tpid = 4242\n}"), {
    loaded: true,
    running: true,
    pid: 4242,
  });
  assert.deepEqual(parsePrint(0, "x = {\n\tstate = not running\n\tlast exit code = 1\n}"), {
    loaded: true,
    running: false,
    lastExit: "1",
  });
});
