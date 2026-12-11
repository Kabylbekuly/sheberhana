import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_LINES,
  checkRules,
  checkVersions,
  countLines,
  loadBaseline,
  writeBaseline,
  findLongFiles,
  formatOffenders,
  isExcluded,
} from "./check-rules.ts";

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./check-rules.ts", import.meta.url));

function mkApp(t: { after: (fn: () => void) => void }, versions: Record<string, string | null> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-check-rules-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgs: Record<string, string | null> = {
    "package.json": "1.2.3",
    "server/package.json": "1.2.3",
    "web/package.json": "1.2.3",
    "shared/package.json": "1.2.3",
    ...versions,
  };
  for (const [rel, ver] of Object.entries(pkgs)) {
    if (ver === null) continue;
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify({ version: ver }) + "\n");
  }
  fs.mkdirSync(path.join(root, "server", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "server", "src", "ok.ts"), "export const x = 1;\n");
  return root;
}

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: APP_DIR });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("countLines и исключение db/migrations.ts работают по правилам", (t) => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("одна строка"), 1);
  assert.equal(countLines("одна строка\n"), 1);
  assert.equal(countLines("первая\nвторая"), 2);
  assert.equal(countLines("первая\nвторая\n"), 2);
  assert.equal(countLines("\n"), 1);

  assert.equal(isExcluded("db/migrations.ts"), true);
  assert.equal(isExcluded("migrations.ts"), false);
  assert.equal(isExcluded("other/migrations.ts"), false);
  assert.equal(isExcluded("nested/db/migrations.ts"), false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-file-length-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, "db"), { recursive: true });
  fs.mkdirSync(path.join(root, "other"), { recursive: true });
  fs.mkdirSync(path.join(root, "nested"), { recursive: true });

  fs.writeFileSync(path.join(root, "db", "migrations.ts"), "x\n".repeat(10));
  fs.writeFileSync(path.join(root, "other", "migrations.ts"), "x\n".repeat(6));
  fs.writeFileSync(path.join(root, "nested", "hook.sh"), "x\n".repeat(7));
  fs.writeFileSync(path.join(root, "exact.ts"), "x\n".repeat(5));
  fs.writeFileSync(path.join(root, "readme.md"), "x\n".repeat(20));

  const { checked, offenders } = findLongFiles(root, 5);
  assert.equal(checked, 3);
  assert.deepEqual(offenders, [
    { rel: "nested/hook.sh", lines: 7 },
    { rel: "other/migrations.ts", lines: 6 },
  ]);
  const msg = formatOffenders(offenders, 5);
  assert.match(msg, /nested\/hook\.sh: 7 строк/);
  assert.match(msg, /other\/migrations\.ts: 6 строк/);
});

test("checkVersions: совпадение, расхождение, неверный формат и отсутствующий package.json", (t) => {
  const okDir = mkApp(t);
  assert.deepEqual(checkVersions(okDir), { version: "1.2.3", errors: [] });

  const mismatch = mkApp(t, { "web/package.json": "1.2.4", "shared/package.json": "0.1.0" });
  const rMismatch = checkVersions(mismatch);
  assert.equal(rMismatch.errors.length, 2);
  assert.match(rMismatch.errors[0]!, /web\/package\.json.*1\.2\.4.*1\.2\.3/);
  assert.match(rMismatch.errors[1]!, /shared\/package\.json.*0\.1\.0.*1\.2\.3/);

  const badFormat = mkApp(t, {
    "package.json": "v1.2",
    "server/package.json": "v1.2",
    "web/package.json": "v1.2",
    "shared/package.json": "v1.2",
  });
  assert.match(checkVersions(badFormat).errors[0]!, /не вида X\.Y\.Z/);

  const missing = mkApp(t, { "server/package.json": null });
  assert.match(checkVersions(missing).errors[0]!, /не удалось прочитать/);
});

test("checkRules: проверяет и потолок строк, и версии; пустой src — ошибка", (t) => {
  const dir = mkApp(t);
  const ok = checkRules(dir, 5);
  assert.equal(ok.ok, true);
  assert.equal(ok.checkedFiles, 1);
  assert.equal(ok.version, "1.2.3");

  fs.writeFileSync(path.join(dir, "server", "src", "big.ts"), "const a = 1;\n".repeat(6));
  const tooLong = checkRules(dir, 5);
  assert.equal(tooLong.ok, true);
  assert.deepEqual(tooLong.errors, []);
  assert.equal(tooLong.warnings.length, 1);
  assert.match(tooLong.warnings[0]!, /^ПРЕДУПРЕЖДЕНИЕ: .*big\.ts: 6 строк \(новый файл длиннее 5\)/);

  fs.rmSync(path.join(dir, "server", "src"), { recursive: true, force: true });
  const noSrc = checkRules(dir, 5);
  assert.equal(noSrc.ok, false);
  assert.match(noSrc.errors[0]!, /не найдено файлов/);
});

test("CLI check-rules.ts: проходит на реальном app/ и на длинном файле предупреждает, на версиях падает с кодом 1", async (t) => {
  const real = await runCli([]);
  assert.equal(real.code, 0, real.stderr);
  assert.match(real.stdout, /check-rules: ok \(\d+ файл\., версия \d+\.\d+\.\d+\)/);

  const bad = mkApp(t, { "server/package.json": "9.9.9" });
  fs.writeFileSync(path.join(bad, "server", "src", "huge.ts"), "x\n".repeat(MAX_LINES + 1));
  const fail = await runCli([bad]);
  assert.equal(fail.code, 1);
  assert.match(fail.stdout, /ПРЕДУПРЕЖДЕНИЕ: .*huge\.ts: 501 строк/);
  assert.match(fail.stderr, /server\/package\.json: версия 9\.9\.9 расходится с app\/package\.json \(1\.2\.3\)/);
});

test("база длин: рост сверх базы — предупреждение, равно базе — тихо, меньше — тихо; версии всё равно ошибка", (t) => {
  const dir = mkApp(t);
  const big = path.join(dir, "server", "src", "big.ts");
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(big, "x\n".repeat(7));
  writeBaseline(dir, 5);
  assert.deepEqual(loadBaseline(dir), { "big.ts": 7 });

  const same = checkRules(dir, 5);
  assert.equal(same.ok, true);
  assert.deepEqual(same.warnings, []);

  fs.writeFileSync(big, "x\n".repeat(8));
  const grown = checkRules(dir, 5);
  assert.equal(grown.ok, true);
  assert.equal(grown.warnings.length, 1);
  assert.match(grown.warnings[0]!, /big\.ts: 8 строк \(было 7\)/);

  fs.writeFileSync(big, "x\n".repeat(6));
  assert.deepEqual(checkRules(dir, 5).warnings, []);

  fs.writeFileSync(path.join(dir, "server", "package.json"), JSON.stringify({ version: "9.9.9" }));
  fs.writeFileSync(big, "x\n".repeat(8));
  const bad = checkRules(dir, 5);
  assert.equal(bad.ok, false);
  assert.equal(bad.warnings.length, 1);
});

test("CLI --write-baseline пишет базу, после неё длинный файл молчит", async (t) => {
  const dir = mkApp(t);
  fs.writeFileSync(path.join(dir, "server", "src", "huge.ts"), "x\n".repeat(MAX_LINES + 3));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  const w = await runCli([dir, "--write-baseline"]);
  assert.equal(w.code, 0, w.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "scripts", "line-baseline.json"), "utf8")), { "huge.ts": MAX_LINES + 3 });
  const r = await runCli([dir]);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stdout, /ПРЕДУПРЕЖДЕНИЕ/);
});
