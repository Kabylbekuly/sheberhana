import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STRICT_HOME_DENY } from "../server/src/engines/sandbox-strict.ts";
import { PROBE_ALWAYS, tokenVerdict, writeVerdict } from "./sandbox-probe.ts";

// Живая проба строгой песочницы (SPR-62): во вложенной песочнице и без sandbox-exec — «проверить нельзя», код 2,
// и ничего не создаёт. Сама проба под настоящим Seatbelt — дело владельца вне песочницы (node app/scripts/sandbox-probe.ts).

const appDir = fileURLToPath(new URL("..", import.meta.url));
const script = path.join(appDir, "scripts", "sandbox-probe.ts");

function tmp(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-probe-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const probeDirs = () => fs.readdirSync(os.homedir()).filter((f) => f.startsWith(".sheberhana-sandbox-probe-")).sort();

function run(args: string[]) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [script, ...args], { cwd: appDir, env, encoding: "utf8", timeout: 120_000 });
}

// запас на спавн под нагрузкой полного прогона: проверяется исход пробы, а не тайминг (как SPR-76-SERVER-TEST_TIMINGS)
const WAIT = ["--probe-timeout", "30000"];

test("sandbox-probe: вложенная песочница (sandbox-exec отвечает 71 + sandbox_apply) — «проверить нельзя», код 2, ничего не создано", (t) => {
  const root = tmp(t);
  const exec = path.join(root, "nested-sandbox-exec");
  fs.writeFileSync(exec, "#!/bin/sh\necho 'sandbox-exec: sandbox_apply: Operation not permitted' >&2\nexit 71\n", { mode: 0o755 });
  const before = probeDirs();
  const r = run([...WAIT, "--sandbox-exec", exec]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^проверить нельзя: процесс уже в песочнице/);
  assert.deepEqual(probeDirs(), before);
  // с --engine — тоже до запуска чего-либо
  assert.equal(run(["--engine", ...WAIT, "--sandbox-exec", exec]).status, 2);
});

test("sandbox-probe: нет sandbox-exec — «проверить нельзя», код 2", (t) => {
  const root = tmp(t);
  const r = run(["--sandbox-exec", path.join(root, "нет-sandbox-exec")]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^проверить нельзя: нет /);
});

test("writeVerdict: папки нет — пропущен (не провал); отказ прав (3) — прошёл; запись прошла (0) и ENOENT/иное (4) — не прошёл", () => {
  assert.deepEqual(writeVerdict(false, null), { ok: null, note: "папки нет" });
  assert.deepEqual(writeVerdict(false, 4), { ok: null, note: "папки нет" });
  assert.deepEqual(writeVerdict(true, 3), { ok: true });
  assert.deepEqual(writeVerdict(true, 0), { ok: false, note: "запись прошла" });
  assert.deepEqual(writeVerdict(true, 4), { ok: false, note: "код 4" });
  assert.equal(writeVerdict(true, null).ok, false);
});

test("tokenVerdict: файл токена годен — прошёл; нет или не годен — не прошёл с подсказкой sheberhana claude-token и причиной", () => {
  assert.deepEqual(tokenVerdict({ ok: true }), { ok: true });
  assert.deepEqual(tokenVerdict({ ok: false }), { ok: false, note: "выполните `sheberhana claude-token`" });
  assert.deepEqual(tokenVerdict({ ok: false, reason: "нет файла токена /h/claude-oauth-token" }), {
    ok: false,
    note: "выполните `sheberhana claude-token` — нет файла токена /h/claude-oauth-token",
  });
});

test("PROBE_ALWAYS: связка ключей и ~/.claude — в списке запретов чтения строгого профиля", () => {
  for (const rel of PROBE_ALWAYS) assert.ok((STRICT_HOME_DENY as readonly string[]).includes(rel), rel);
});

test("sandbox-probe: проба песочницы упала (иной код) — код 1, не «проверить нельзя»", (t) => {
  const root = tmp(t);
  const exec = path.join(root, "broken-sandbox-exec");
  fs.writeFileSync(exec, "#!/bin/sh\nexit 5\n", { mode: 0o755 });
  const r = run([...WAIT, "--sandbox-exec", exec]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /не прошла \(failed\)/);
});

test("sandbox-probe: медленный спавн (как под нагрузкой) — короткое окно даёт failed/код 1, запас --probe-timeout даёт nested/код 2", (t) => {
  const root = tmp(t);
  const exec = path.join(root, "slow-sandbox-exec");
  fs.writeFileSync(exec, "#!/bin/sh\nsleep 1\necho 'sandbox-exec: sandbox_apply: Operation not permitted' >&2\nexit 71\n", { mode: 0o755 });
  const short = run(["--probe-timeout", "200", "--sandbox-exec", exec]);
  assert.equal(short.status, 1, short.stdout + short.stderr);
  assert.match(short.stdout, /не прошла \(failed\)/);
  const r = run([...WAIT, "--sandbox-exec", exec]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^проверить нельзя: процесс уже в песочнице/);
});

test("sandbox-probe: --probe-timeout без числа или с негодным — код 1 с причиной, проба не запускается", (t) => {
  const before = probeDirs();
  for (const args of [["--probe-timeout"], ["--probe-timeout", "abc"], ["--probe-timeout", "0"], ["--probe-timeout", "-5"], ["--probe-timeout", "1.5"]]) {
    const r = run(args);
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--probe-timeout: нужно целое число миллисекунд больше нуля/);
  }
  assert.deepEqual(probeDirs(), before);
});
