import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECK_SANDBOX_SKIP, inCheckSandbox } from "./helpers/check-sandbox.ts";
import { allowUnsandboxed, probeSandbox, SANDBOX_EXEC, sandboxed, SANDBOX_MARKER } from "../src/engines/sandbox.ts";

// Помощник тестов внутри песочницы проверки (helpers/check-sandbox.ts): разрешение без вложенной обёртки ставится
// только при маркере ровно "1" и ответе пробы «nested»; рабочий сервис его не импортирует.

test("inCheckSandbox: только маркер \"1\" вместе с пробой nested", () => {
  assert.equal(inCheckSandbox({ [SANDBOX_MARKER]: "1" }, "nested"), true);
  for (const probe of ["ok", "failed", "missing"]) assert.equal(inCheckSandbox({ [SANDBOX_MARKER]: "1" }, probe), false, probe);
  for (const v of [undefined, "", "0", "yes", " 1"]) assert.equal(inCheckSandbox({ [SANDBOX_MARKER]: v }, "nested"), false, String(v));
  assert.equal(inCheckSandbox({}, "nested"), false);
});

test("CHECK_SANDBOX_SKIP и разрешение без песочницы — ровно по маркеру процесса и пробе настоящего sandbox-exec", async () => {
  const inside = inCheckSandbox(process.env, await probeSandbox(SANDBOX_EXEC).catch(() => "failed"));
  assert.equal(Boolean(CHECK_SANDBOX_SKIP), inside);
  if (inside) {
    assert.match(String(CHECK_SANDBOX_SKIP), /внутри песочницы проверки/);
    assert.equal(allowUnsandboxed(process.env), true, "внутри песочницы проверки тестовому процессу разрешён запуск без вложенной обёртки");
  }
});

test("sandboxed() сам по себе не читает разрешение из окружения: без параметра allowUnsandboxed — отказ во вложенной песочнице", async (t) => {
  // помощник меняет только process.env тестового процесса; sandboxed() по умолчанию allowUnsandboxed = false
  const probe = await probeSandbox(SANDBOX_EXEC).catch(() => "failed");
  if (probe !== "nested") {
    t.skip(`проба ${probe}: вложенности нет, отказ вложенной обёртки здесь не проверить`);
    return;
  }
  const r = sandboxed("/bin/sh", ["-c", "true"], { home: "/h", env: process.env, cwd: "/", warn: () => {}, inside: true });
  assert.equal(r.sandboxed, false);
  assert.match(r.error ?? "", /отказ запуска/);
});
