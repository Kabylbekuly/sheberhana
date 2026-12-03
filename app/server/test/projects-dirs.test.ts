import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BoardError } from "../src/core/errors.ts";
import { listDirs } from "../src/projects/dirs.ts";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-dirs-")));
}

function fixture(): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, "b"));
  fs.mkdirSync(path.join(root, "A"));
  fs.mkdirSync(path.join(root, ".hidden"));
  fs.writeFileSync(path.join(root, "f.txt"), "x");
  fs.symlinkSync(path.join(root, "b"), path.join(root, "link"));
  execFileSync("git", ["init", "-q", path.join(root, "repo")], { stdio: "ignore" });
  fs.mkdirSync(path.join(root, "wt"));
  fs.writeFileSync(path.join(root, "wt", ".git"), "gitdir: /nowhere\n");
  return root;
}

function snapshot(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort();
}

function fail(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof BoardError);
    return { code: e.code, message: e.message };
  }
  assert.fail("ожидалась ошибка");
}

test("только папки, без скрытых и симлинков, по алфавиту, git помечены", () => {
  const root = fixture();
  const before = snapshot(root);
  const l = listDirs(root, { home: root });
  assert.deepEqual(l.entries.map((e) => e.name), ["A", "b", "repo", "wt"]);
  assert.deepEqual(l.entries.map((e) => e.git), [false, false, true, true]);
  assert.equal(l.entries[0]!.path, path.join(root, "A"));
  assert.equal(l.path, root);
  assert.equal(l.parent, path.dirname(root));
  assert.equal(l.truncated, false);
  assert.deepEqual(snapshot(root), before);
});

test("без пути — домашняя папка из опций; у / parent null", () => {
  const root = fixture();
  const l = listDirs(undefined, { home: root });
  assert.equal(l.path, root);
  assert.equal(l.home, root);
  assert.equal(listDirs("/", { home: root }).parent, null);
});

test("ошибки: относительный, несуществующий, файл", () => {
  const root = fixture();
  const rel = fail(() => listDirs("rel/x", { home: root }));
  assert.equal(rel.code, "bad_request");
  assert.equal(rel.message, "Путь должен начинаться с «/»");
  const missing = path.join(root, "nope");
  const nf = fail(() => listDirs(missing, { home: root }));
  assert.equal(nf.code, "not_found");
  assert.equal(nf.message, `Папки ${missing} нет`);
  const file = path.join(root, "f.txt");
  const nd = fail(() => listDirs(file, { home: root }));
  assert.equal(nd.code, "bad_request");
  assert.equal(nd.message, `${file} — не папка`);
});

test("limit обрезает список и ставит truncated", () => {
  const root = fixture();
  const l = listDirs(root, { home: root, limit: 2 });
  assert.equal(l.entries.length, 2);
  assert.equal(l.truncated, true);
});
