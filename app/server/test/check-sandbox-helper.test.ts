import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { allowInCheckSandbox, CHECK_SANDBOX_REASON, CHECK_SANDBOX_SKIP, inCheckSandbox } from "./helpers/check-sandbox.ts";
import {
  ALLOW_UNSANDBOXED_VAR,
  allowUnsandboxed,
  NESTED_EXIT,
  probeSandbox,
  SANDBOX_EXEC,
  sandboxed,
  SANDBOX_MARKER,
} from "../src/engines/sandbox.ts";

// Помощник тестов внутри песочницы проверки (helpers/check-sandbox.ts): разрешение без вложенной обёртки ставится
// только при маркере ровно "1" и ответе пробы «nested»; рабочий сервис его не импортирует.

const HELPER = path.join(import.meta.dirname, "helpers", "check-sandbox.ts");

test("inCheckSandbox: только маркер \"1\" вместе с пробой nested", () => {
  assert.equal(inCheckSandbox({ [SANDBOX_MARKER]: "1" }, "nested"), true);
  for (const probe of ["ok", "failed", "missing"]) assert.equal(inCheckSandbox({ [SANDBOX_MARKER]: "1" }, probe), false, probe);
  for (const v of [undefined, "", "0", "yes", " 1"]) assert.equal(inCheckSandbox({ [SANDBOX_MARKER]: v }, "nested"), false, String(v));
  assert.equal(inCheckSandbox({}, "nested"), false);
});

test("allowInCheckSandbox: разрешение ставит только внутри песочницы проверки, иначе env не трогает", () => {
  const inside: NodeJS.ProcessEnv = { [SANDBOX_MARKER]: "1" };
  assert.equal(allowInCheckSandbox(inside, "nested"), CHECK_SANDBOX_REASON);
  assert.equal(inside[ALLOW_UNSANDBOXED_VAR], "1");
  assert.equal(allowUnsandboxed(inside), true);

  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ [SANDBOX_MARKER]: "1" }, "ok"],
    [{ [SANDBOX_MARKER]: "1" }, "failed"],
    [{ [SANDBOX_MARKER]: "1" }, "missing"],
    [{ [SANDBOX_MARKER]: "0" }, "nested"],
    [{}, "nested"],
    [{}, "ok"],
  ];
  for (const [env, probe] of cases) {
    const before = { ...env };
    assert.equal(allowInCheckSandbox(env, probe), false, `${JSON.stringify(before)} ${probe}`);
    assert.deepEqual(env, before, `env не тронут: ${JSON.stringify(before)} ${probe}`);
    assert.equal(allowUnsandboxed(env), false);
  }
});

/** Импорт помощника в отдельном node с чистым окружением: что он поставил в process.env и что отдал. */
function importHelper(extra: NodeJS.ProcessEnv): { skip: string | false; allow: string | null } {
  const code =
    `const m = await import(${JSON.stringify(pathToFileURL(HELPER).href)});` +
    `console.log(JSON.stringify({ skip: m.CHECK_SANDBOX_SKIP, allow: process.env.${ALLOW_UNSANDBOXED_VAR} ?? null }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.tmpdir(), ...extra },
  });
  assert.equal(r.status, 0, `импорт помощника упал: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { skip: string | false; allow: string | null };
}

test("импорт помощника без маркера песочницы (терминал, CI) не ставит разрешение без песочницы", () => {
  assert.deepEqual(importHelper({}), { skip: false, allow: null });
  assert.deepEqual(importHelper({ [SANDBOX_MARKER]: "0" }), { skip: false, allow: null });
});

test("импорт помощника с маркером: разрешение — ровно при пробе nested настоящего sandbox-exec", async () => {
  const nested = (await probeSandbox(SANDBOX_EXEC).catch(() => "failed")) === "nested";
  assert.deepEqual(
    importHelper({ [SANDBOX_MARKER]: "1" }),
    nested ? { skip: CHECK_SANDBOX_REASON, allow: "1" } : { skip: false, allow: null },
  );
});

test("CHECK_SANDBOX_SKIP этого процесса согласован с маркером и пробой настоящего sandbox-exec", async () => {
  const inside = inCheckSandbox(process.env, await probeSandbox(SANDBOX_EXEC).catch(() => "failed"));
  assert.equal(CHECK_SANDBOX_SKIP, inside ? CHECK_SANDBOX_REASON : false);
  if (inside) assert.equal(allowUnsandboxed(process.env), true);
});

test("sandboxed() по умолчанию во вложенной песочнице отказывает; без обёртки — только с явным allowUnsandboxed", async (t) => {
  // заглушка sandbox-exec отвечает как вложенный: код 71 и sandbox_apply — проба nested на любой машине и в CI
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-nested-exec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, "sandbox-exec");
  fs.writeFileSync(stub, `#!/bin/sh\necho "sandbox-exec: sandbox_apply: Operation not permitted" >&2\nexit ${NESTED_EXIT}\n`, { mode: 0o755 });
  assert.equal(await probeSandbox(stub), "nested");

  const base = {
    home: "/h",
    env: { ...process.env, [ALLOW_UNSANDBOXED_VAR]: "1" },
    cwd: "/",
    sandboxExec: stub,
    warn: () => {},
  };
  for (const inside of [true, false]) {
    // allowUnsandboxed не передан: sandboxed() не читает разрешение из env, даже когда переменная выставлена явно
    const r = sandboxed("/bin/sh", ["-c", "true"], { ...base, inside });
    assert.equal(r.sandboxed, false);
    assert.match(r.error ?? "", /отказ запуска/, `inside=${inside}`);
    assert.equal(r.bin, "/bin/sh");
    assert.equal(r.args.at(-1), r.error, "вместо команды — печать отказа и выход 71");
    assert.match(r.args[1] ?? "", new RegExp(`exit ${NESTED_EXIT}`));
  }
  const foreign = sandboxed("/bin/sh", ["-c", "true"], { ...base, inside: false, allowUnsandboxed: true });
  assert.match(foreign.error ?? "", /чужой песочнице/, "без маркера разрешение обёртку не снимает");

  const allowed = sandboxed("/bin/sh", ["-c", "true"], { ...base, inside: true, allowUnsandboxed: true });
  assert.deepEqual(allowed, { bin: "/bin/sh", args: ["-c", "true"], sandboxed: false });
});
