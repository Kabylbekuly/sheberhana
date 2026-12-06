// Проверка машины (scripts/doctor.ts): разбор версий и входа claude, вывод строк.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blockers, checkMachine, formatChecks, parseLoggedIn, versionOf } from "./doctor.ts";
import type { Run } from "./doctor.ts";

test("versionOf: номер версии из первой строки вывода", () => {
  assert.equal(versionOf("git version 2.39.5 (Apple Git-154)\n"), "2.39.5");
  assert.equal(versionOf("2.1.325 (Claude Code)\n"), "2.1.325");
  assert.equal(versionOf("codex-cli 0.98.0-alpha.1\nmore"), "0.98.0-alpha.1");
  assert.equal(versionOf("qwen\n"), "qwen");
});

test("parseLoggedIn: true/false из JSON; не JSON или без поля — null", () => {
  assert.equal(parseLoggedIn('{"loggedIn":true}'), true);
  assert.equal(parseLoggedIn('{"loggedIn":false}'), false);
  assert.equal(parseLoggedIn('{"loggedIn":"yes"}'), null);
  assert.equal(parseLoggedIn("Logged in as someone"), null);
  assert.equal(parseLoggedIn(""), null);
});

test("checkMachine: старый Node — обязательная проблема; не macOS — своя подсказка про git", async () => {
  const none: Run = async () => ({ code: 127, stdout: "" });
  const lines = await checkMachine(none, { nodeVersion: "22.11.0", platform: "linux" });
  assert.deepEqual(blockers(lines).map((l) => l.name), ["node", "git"]);
  const text = formatChecks(lines);
  assert.match(text, /✗ Node\.js 22\.11\.0\n\s+нужен Node\.js 24 или новее: https:\/\/nodejs\.org/);
  assert.match(text, /sudo apt install git/);
  assert.doesNotMatch(text, /xcode-select|brew/);
  assert.match(text, /✓ других движков нет/);
});
