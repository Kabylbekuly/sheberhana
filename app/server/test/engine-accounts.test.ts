import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AccountConfigError, accountSecretFiles, engineAccountOrder, loadAccountsConfig, resolveAccountPaths } from "../src/engines/accounts.ts";
import { deniedPaths } from "../src/engines/sandbox.ts";

function tmp(t: { after(f: () => void): void }): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sh-acc-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return fs.realpathSync(d);
}
const cfg = (home: string, v: unknown) => fs.writeFileSync(path.join(home, "accounts.json"), typeof v === "string" ? v : JSON.stringify(v));
const two = [
  { engine: "claude", id: "work", label: "Работа", enabled: true },
  { engine: "codex", id: "work", label: "Работа", enabled: true },
  { engine: "claude", id: "off", label: "Выкл", enabled: false },
];

test("без accounts.json: пусто, default — прежние пути", (t) => {
  const home = tmp(t);
  const uh = tmp(t);
  assert.deepEqual(loadAccountsConfig(home), []);
  const c = resolveAccountPaths(home, { engine: "claude", account_id: "default" }, uh);
  assert.equal(c.state, path.join(home, "claude-home"));
  assert.equal(c.tokenFile, path.join(home, "claude-oauth-token"));
  const x = resolveAccountPaths(home, { engine: "codex", account_id: "default" }, uh);
  assert.equal(x.state, path.join(uh, ".sheberhana", "codex-home"));
  assert.equal(x.authFile, path.join(uh, ".sheberhana", "codex-home", "auth.json"));
  assert.deepEqual(engineAccountOrder(home, "claude"), [{ engine: "claude", account_id: "default" }]);
});

test("две независимые пары engine/account: свои папки и порядок", (t) => {
  const home = tmp(t);
  cfg(home, two);
  const uh = tmp(t);
  const c = resolveAccountPaths(home, { engine: "claude", account_id: "work" }, uh);
  const x = resolveAccountPaths(home, { engine: "codex", account_id: "work" }, uh);
  assert.equal(c.state, path.join(home, "accounts", "claude", "work", "state"));
  assert.equal(c.tokenFile, path.join(home, "accounts", "claude", "work", "claude-oauth-token"));
  assert.equal(x.authFile, path.join(home, "accounts", "codex", "work", "state", "auth.json"));
  assert.notEqual(c.state, x.state);
  assert.deepEqual(engineAccountOrder(home, "claude").map((a) => a.account_id), ["default", "work"]);
});

test("неверный конфиг и неизвестный аккаунт — ошибка, не default", (t) => {
  const home = tmp(t);
  const uh = tmp(t);
  cfg(home, "{ не json");
  assert.throws(() => loadAccountsConfig(home), AccountConfigError);
  cfg(home, [{ engine: "claude", id: "default", label: "x", enabled: true }]);
  assert.throws(() => loadAccountsConfig(home), AccountConfigError);
  cfg(home, two);
  assert.throws(() => resolveAccountPaths(home, { engine: "claude", account_id: "nope" }, uh), /неизвестный аккаунт/);
  assert.throws(() => resolveAccountPaths(home, { engine: "claude", account_id: "../x" }, uh), AccountConfigError);
  cfg(home, [{ engine: "claude", id: "a", label: "секрет-токен-123", enabled: "yes" }]);
  assert.throws(
    () => loadAccountsConfig(home),
    (e: Error) => e instanceof AccountConfigError && !e.message.includes("секрет-токен-123"),
  );
});

test("запреты: конфиг, токены, чужие входы закрыты; свой вход Codex открыт, токен — нет", (t) => {
  const home = tmp(t);
  const uh = tmp(t);
  cfg(home, two);
  fs.mkdirSync(path.join(home, "accounts", "codex", "stray", "state"), { recursive: true }); // папка вне конфига
  const w = path.join(home, "accounts");
  const denied = deniedPaths(home, uh);
  for (const p of [
    path.join(home, "accounts.json"),
    path.join(w, "claude", "work", "claude-oauth-token"),
    path.join(w, "codex", "work", "state", "auth.json"),
    path.join(w, "codex", "stray", "state", "auth.json"),
  ]) assert.ok(denied.includes(p), p);
  const own = deniedPaths(home, uh, { engine: "codex", account_id: "work" });
  assert.ok(!own.includes(path.join(w, "codex", "work", "state", "auth.json")));
  assert.ok(own.includes(path.join(w, "codex", "stray", "state", "auth.json")));
  assert.ok(own.includes(path.join(w, "claude", "work", "claude-oauth-token")));
  assert.ok(own.includes(path.join(home, "accounts.json")));
});

test("запрет по цели ссылки и при битом конфиге", (t) => {
  const home = tmp(t);
  const uh = tmp(t);
  const real = tmp(t);
  fs.writeFileSync(path.join(real, "t"), "x");
  fs.mkdirSync(path.join(home, "accounts", "claude", "work"), { recursive: true });
  fs.symlinkSync(path.join(real, "t"), path.join(home, "accounts", "claude", "work", "claude-oauth-token"));
  cfg(home, "битый");
  const denied = deniedPaths(home, uh);
  assert.ok(denied.includes(path.join(real, "t")));
  assert.ok(accountSecretFiles(home).includes(path.join(home, "accounts", "claude", "work", "claude-oauth-token")));
  assert.ok(denied.includes(path.join(home, "accounts.json")));
});
