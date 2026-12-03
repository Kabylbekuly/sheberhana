import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_LINES = 500;
const EXTENSIONS = new Set([".ts", ".sh"]);
const EXCLUDED = new Set(["db/migrations.ts"]);
const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");

type Offender = { rel: string; lines: number };

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function isExcluded(relPath: string): boolean {
  return EXCLUDED.has(relPath.split(path.sep).join("/"));
}

function findLongFiles(dir: string, limit = MAX_LINES): { checked: number; offenders: Offender[] } {
  let checked = 0;
  const offenders: Offender[] = [];
  for (const entry of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const rel = entry.split(path.sep).join("/");
    if (!EXTENSIONS.has(path.extname(rel))) continue;
    const full = path.join(dir, entry);
    if (!fs.statSync(full).isFile()) continue;
    if (isExcluded(rel)) continue;
    checked += 1;
    const lines = countLines(fs.readFileSync(full, "utf8"));
    if (lines > limit) offenders.push({ rel, lines });
  }
  offenders.sort((a, b) => b.lines - a.lines || a.rel.localeCompare(b.rel));
  return { checked, offenders };
}

function formatOffenders(offenders: Offender[], limit: number): string {
  const list = offenders.map((o) => `  ${o.rel}: ${o.lines} строк`).join("\n");
  return `Файлы app/server/src длиннее ${limit} строк (${offenders.length}):\n${list}`;
}

test("файлы сервиса не длиннее 500 строк, кроме db/migrations.ts", () => {
  const { checked, offenders } = findLongFiles(SRC_DIR, MAX_LINES);
  assert.ok(checked > 0, `в ${SRC_DIR} не найдено файлов .ts/.sh`);
  assert.equal(offenders.length, 0, formatOffenders(offenders, MAX_LINES));
});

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
