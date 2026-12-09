import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NESTED_SANDBOX_MARK, nestedSandboxFailures, runCheck } from "../src/runner/check.ts";
import { createKeepAwake } from "../src/runner/keep-awake.ts";
import { NESTED_EXIT, probeSandbox } from "../src/engines/sandbox.ts";

// Решение владельца (SPR-72): проверка без песочницы не вводится — runCheck всегда в Seatbelt.
// Класс «вложенная песочница»: распознать по выводу можно, запускать без песочницы — нельзя.

const markLine = `[sheberhana] отказ запуска: /usr/bin/${NESTED_SANDBOX_MARK} (SHEBERHANA_SANDBOXED=1), но что она наша, проверить нельзя`;

test("nestedSandboxFailures: только отказы вложенной песочницы — класс, упавшие тесты возвращаются", () => {
  const output = [
    "✔ passes (1ms)",
    "✖ nested one (5ms)",
    "  Error: проверка упала",
    `  ${markLine}`,
    "✖ nested two (3.5ms)",
    "  AssertionError: expected ok",
    `  ${markLine}`,
    "ℹ tests 3",
  ].join("\n");
  assert.deepEqual(nestedSandboxFailures(output, ["nested one", "nested two"]), ["nested one", "nested two"]);
});

test("nestedSandboxFailures: есть другой упавший тест — не класс", () => {
  const output = [
    "✖ nested one (5ms)",
    `  ${markLine}`,
    "✖ real bug (2ms)",
    "  AssertionError: expected 1 to equal 2",
  ].join("\n");
  assert.equal(nestedSandboxFailures(output, ["nested one", "real bug"]), null);
});

test("nestedSandboxFailures: маркер вне блока падения (в шапке или у прошедшего теста) — не класс", () => {
  const header = [markLine, "✖ real bug (2ms)", "  AssertionError: expected 1 to equal 2"].join("\n");
  assert.equal(nestedSandboxFailures(header, ["real bug"]), null);
  const passed = ["✖ real bug (2ms)", "  AssertionError: нет", "✔ other (1ms)", `  ${markLine}`].join("\n");
  assert.equal(nestedSandboxFailures(passed, ["real bug"]), null);
});

test("nestedSandboxFailures: нет имён упавших тестов или нет маркера — не класс", () => {
  assert.equal(nestedSandboxFailures(markLine, []), null);
  assert.equal(nestedSandboxFailures("✖ real bug (2ms)\n  AssertionError: нет", ["real bug"]), null);
});

test("nestedSandboxFailures: ANSI, \\r\\n и форматы vitest/node-tap распознаются", () => {
  const node = `✖ nested one (5ms)\r\n  ${markLine}\r\n`.replace(/✖/g, "\x1b[31m✖\x1b[0m");
  assert.deepEqual(nestedSandboxFailures(node, ["nested one"]), ["nested one"]);
  const vitest = ` FAIL  src/a.test.ts > case\n  ${markLine}\n`;
  assert.deepEqual(nestedSandboxFailures(vitest, ["src/a.test.ts > case"]), ["src/a.test.ts > case"]);
  const tap = `not ok 1 - tap case\n  ---\n  ${markLine}\n  ...\n`;
  assert.deepEqual(nestedSandboxFailures(tap, ["tap case"]), ["tap case"]);
});

test("runCheck: нет sandbox-exec и нет разрешения — отказ, команда не запускается", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-unsandboxed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls: string[] = [];
  t.mock.method(cp, "spawn", (_bin: string, args: string[]) => {
    calls.push(args.at(-1)!);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setTimeout(() => child.emit("close", 0), 1);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const res = await runCheck(dir, "echo ran", {
    keepAwake: createKeepAwake({ platform: "linux" }),
    sandboxExec: path.join(dir, "missing-sandbox-exec"),
    allowUnsandboxed: false,
    timeoutMs: 5000,
  });
  assert.equal(res.ok, false);
  assert.equal(res.skipped, false);
  assert.match(res.output, /агент не запущен/);
  assert.deepEqual(calls, [], "без песочницы команда проверки не запускается");
});

/** Заглушка sandbox-exec отвечает как вложенный: код 71 и sandbox_apply — проба nested на любой машине и в CI. */
function nestedStub(t: { after: (fn: () => void) => void }): { dir: string; stub: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-nested-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, "sandbox-exec");
  fs.writeFileSync(stub, `#!/bin/sh\necho "sandbox-exec: sandbox_apply: Operation not permitted" >&2\nexit ${NESTED_EXIT}\n`, { mode: 0o755 });
  return { dir, stub };
}

/** Прогрев пробы: под нагрузкой машины запуск заглушки может не успеть за 5 с — таймаут не кэшируется, пробуем ещё. */
async function warmNestedProbe(stub: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    if ((await probeSandbox(stub).catch(() => "failed")) === "nested") return;
  }
  assert.fail("проба заглушки sandbox-exec не дала «nested» — отказ вложенной песочницы не проверить");
}

for (const inside of [false, true]) {
  test(`runCheck: вложенная песочница (inside=${inside}) без разрешения — отказ запуска, команда не выполняется`, async (t) => {
    const { dir, stub } = nestedStub(t);
    await warmNestedProbe(stub);
    const ran = path.join(dir, "ran");
    const res = await runCheck(dir, `touch ${ran}`, {
      keepAwake: createKeepAwake({ platform: "linux" }),
      sandboxExec: stub,
      sandboxInside: inside,
      allowUnsandboxed: false,
      timeoutMs: 30000,
    });
    assert.equal(res.ok, false);
    assert.match(res.output, /отказ запуска/);
    assert.match(res.output, inside ? new RegExp(NESTED_SANDBOX_MARK) : /процесс в чужой песочнице/);
    assert.equal(fs.existsSync(ran), false, "команда проверки не выполнилась");
  });
}
