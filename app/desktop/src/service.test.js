import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isExternalUrl, isHealthy, isServiceUrl, ownerLoginUrl, serviceConfig, startService, waitHealthy } from "./service.js";
import { splashHtml, RETRY_URL } from "./splash.js";
import { loadState, saveState, visibleOn } from "./window-state.js";

function tmpHome(token) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-desktop-"));
  if (token !== undefined) fs.writeFileSync(path.join(dir, "token"), token);
  return dir;
}

test("serviceConfig: порт и папка как у CLI", () => {
  const c = serviceConfig({}, "/Users/x");
  assert.equal(c.origin, "http://127.0.0.1:4310");
  assert.equal(c.home, "/Users/x/.sheberhana");
  assert.equal(c.plist, "/Users/x/Library/LaunchAgents/dev.sheberhana.service.plist");
  assert.equal(serviceConfig({ SHEBERHANA_PORT: "5000", SHEBERHANA_HOME: "/d" }, "/Users/x").origin, "http://127.0.0.1:5000");
  assert.equal(serviceConfig({ SHEBERHANA_PORT: "nope" }, "/Users/x").port, 4310);
});

test("окно ходит только на 127.0.0.1:<порт>", () => {
  const c = serviceConfig({}, "/Users/x");
  assert.equal(isServiceUrl(c, "http://127.0.0.1:4310/board"), true);
  assert.equal(isServiceUrl(c, "http://127.0.0.1:4311/"), false);
  assert.equal(isServiceUrl(c, "http://localhost:4310/"), false);
  assert.equal(isServiceUrl(c, "http://127.0.0.1:4310.evil.com/"), false);
  assert.equal(isServiceUrl(c, "file:///etc/passwd"), false);
  assert.equal(isExternalUrl("https://github.com/x"), true);
  assert.equal(isExternalUrl("javascript:alert(1)"), false);
  assert.equal(isExternalUrl("file:///Applications"), false);
});

test("isHealthy: ok из ответа, сбой сети — false; токен уходит заголовком", async () => {
  const c = serviceConfig({ SHEBERHANA_HOME: tmpHome("secret\n") });
  let seen;
  const ok = await isHealthy(c, {
    fetchImpl: async (url, init) => {
      seen = { url, auth: init.headers.authorization };
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(seen, { url: "http://127.0.0.1:4310/api/health", auth: "Bearer secret" });
  assert.equal(await isHealthy(c, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } }), false);
  assert.equal(await isHealthy(c, { fetchImpl: async () => ({ ok: false }) }), false);
});

test("ownerLoginUrl: ссылка только правильного вида; без токена — нет", async () => {
  const c = serviceConfig({ SHEBERHANA_HOME: tmpHome("secret") });
  const reply = (body) => async () => ({ ok: true, json: async () => body });
  assert.equal(await ownerLoginUrl(c, { fetchImpl: reply({ path: "/login/owner/abc_DEF-1" }) }), "http://127.0.0.1:4310/login/owner/abc_DEF-1");
  assert.equal(await ownerLoginUrl(c, { fetchImpl: reply({ path: "https://evil.com/login/owner/x" }) }), undefined);
  assert.equal(await ownerLoginUrl(c, { fetchImpl: reply({ path: "/login/owner/a/../../x" }) }), undefined);
  assert.equal(await ownerLoginUrl(c, { fetchImpl: reply(null) }), undefined);
  const none = serviceConfig({ SHEBERHANA_HOME: tmpHome() });
  assert.equal(await ownerLoginUrl(none, { fetchImpl: () => assert.fail("без токена запроса нет") }), undefined);
});

test("startService: загружена — kickstart, нет — bootstrap, нет plist — подсказка install", { skip: process.platform !== "darwin" }, async () => {
  const c = serviceConfig({}, "/Users/x");
  const calls = [];
  const runImpl = (code) => async (cmd, args) => {
    calls.push(args[0]);
    return { code: args[0] === "print" ? code : 0, stdout: "", stderr: "" };
  };
  await startService(c, { runImpl: runImpl(0), uid: 501, exists: () => true });
  await startService(c, { runImpl: runImpl(113), uid: 501, exists: () => true });
  assert.deepEqual(calls, ["print", "kickstart", "print", "bootstrap"]);
  await assert.rejects(startService(c, { runImpl: runImpl(0), exists: () => false }), /sheberhana install/);
  const failing = async () => ({ code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" });
  await assert.rejects(startService(c, { runImpl: failing, exists: () => true }), /код 5: Bootstrap failed/);
});

test("waitHealthy: ждёт до таймаута", async () => {
  let n = 0;
  assert.equal(await waitHealthy({}, { check: async () => ++n >= 3, sleep: async () => {}, timeoutMs: 5000 }), true);
  assert.equal(await waitHealthy({}, { check: async () => false, sleep: async () => {}, timeoutMs: 1000, stepMs: 500 }), false);
});

test("splash: текст экранируется, кнопка ведёт на RETRY_URL", () => {
  const html = splashHtml({ state: "error", origin: "http://127.0.0.1:4310", message: "<img src=x>" });
  assert.ok(html.includes("&lt;img src=x&gt;"));
  assert.ok(html.includes(`href="${RETRY_URL}"`));
  assert.ok(!html.includes("<script"));
});

test("window-state: сохраняется, битый файл — по умолчанию, место за экраном не берётся", () => {
  const dir = tmpHome();
  assert.deepEqual(loadState(dir), { width: 1280, height: 820 });
  saveState(dir, { x: 10, y: 20, width: 900, height: 700, maximized: false });
  const s = loadState(dir);
  assert.deepEqual(s, { x: 10, y: 20, width: 900, height: 700, maximized: false });
  const displays = [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
  assert.equal(visibleOn(s, displays), true);
  assert.equal(visibleOn({ ...s, x: 5000 }, displays), false);
  fs.writeFileSync(path.join(dir, "window-state.json"), "{oops");
  assert.deepEqual(loadState(dir), { width: 1280, height: 820 });
});
