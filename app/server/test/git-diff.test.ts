import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitOk } from "../src/git/exec.ts";
import { PATCH_LIMIT, taskDiff } from "../src/git/diff.ts";
import { ensureTaskWorktree, removeTaskWorktree } from "../src/git/worktree.ts";

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-diff-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "mod.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(repo, "del.txt"), "bye\n");
  fs.writeFileSync(path.join(repo, "old name.txt"), "l1\nl2\nl3\nl4\nl5\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  return repo;
}

// в копии задачи: изменённый, добавленный (с пробелом в имени), удалённый, переименованный и двоичный файлы
async function changeInWorktree(repo: string, id: string): Promise<string> {
  const { path: wt } = await ensureTaskWorktree(repo, id);
  fs.writeFileSync(path.join(wt, "mod.txt"), "one\nTWO\nthree\n");
  fs.writeFileSync(path.join(wt, "new file.txt"), "hello\n");
  fs.writeFileSync(path.join(wt, "bin.dat"), Buffer.from([0, 1, 2, 0, 255, 0]));
  fs.rmSync(path.join(wt, "del.txt"));
  fs.renameSync(path.join(wt, "old name.txt"), path.join(wt, "renamed name.txt"));
  await gitOk(wt, ["add", "-A"]);
  await gitOk(wt, ["commit", "-q", "-m", "work"]);
  return wt;
}

function byPath(files: { path: string }[], p: string) {
  const f = files.find((x) => x.path === p);
  assert.ok(f, "нет файла " + p);
  return f as (typeof files)[number] & Record<string, unknown>;
}

function checkFiles(d: Awaited<ReturnType<typeof taskDiff>>) {
  assert.equal(d.files.length, 5);
  const mod = byPath(d.files, "mod.txt");
  assert.deepEqual([mod.status, mod.added, mod.removed], ["modified", 2, 1]);
  const add = byPath(d.files, "new file.txt");
  assert.deepEqual([add.status, add.added, add.removed], ["added", 1, 0]);
  const del = byPath(d.files, "del.txt");
  assert.deepEqual([del.status, del.added, del.removed], ["deleted", 0, 1]);
  const ren = byPath(d.files, "renamed name.txt");
  assert.deepEqual([ren.status, ren.old_path, ren.added, ren.removed], ["renamed", "old name.txt", 0, 0]);
  const bin = byPath(d.files, "bin.dat");
  assert.deepEqual([bin.status, bin.added, bin.removed], ["added", null, null]);
  assert.match(d.patch, /^\+TWO$/m);
  assert.match(d.patch, /^\+hello$/m);
  assert.match(d.patch, /^-bye$/m);
  assert.equal(d.truncated, false);
}

test("рабочая копия: все виды изменений, пробелы в именах, переименование, двоичный файл", async (t) => {
  const repo = await makeRepo(t);
  await changeInWorktree(repo, "T-1");
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-1" });
  assert.equal(d.source, "worktree");
  assert.equal(d.base, "main");
  assert.equal(d.head, "task/T-1");
  checkFiles(d);
});

test("рабочая копия: видна незакоммиченная правка", async (t) => {
  const repo = await makeRepo(t);
  const wt = await changeInWorktree(repo, "T-2");
  fs.writeFileSync(path.join(wt, "mod.txt"), "one\nTWO\nthree\nuncommitted\n");
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-2" });
  assert.equal(d.source, "worktree");
  assert.match(d.patch, /^\+uncommitted$/m);
  assert.equal(byPath(d.files, "mod.txt").added, 3);
});

test("только ветка: source branch", async (t) => {
  const repo = await makeRepo(t);
  const wt = await changeInWorktree(repo, "T-3");
  await gitOk(repo, ["worktree", "remove", "--force", wt]);
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-3" });
  assert.equal(d.source, "branch");
  assert.equal(d.base, "main");
  assert.equal(d.head, "task/T-3");
  checkFiles(d);
});

test("после слияния --no-ff и удаления ветки: source merged с теми же файлами", async (t) => {
  const repo = await makeRepo(t);
  await changeInWorktree(repo, "T-4");
  await gitOk(repo, ["merge", "--no-ff", "-q", "-m", "merge", "task/T-4"]);
  const merged = (await gitOk(repo, ["rev-parse", "--short", "HEAD"])).stdout.trim();
  await removeTaskWorktree(repo, "T-4");
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-4", merged });
  assert.equal(d.source, "merged");
  assert.equal(d.head, merged);
  checkFiles(d);
});

test("нет ни ветки, ни merged: none", async (t) => {
  const repo = await makeRepo(t);
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-5" });
  assert.equal(d.source, "none");
  assert.deepEqual(d.files, []);
  assert.equal(d.patch, "");
  assert.equal(d.truncated, false);
  const bad = await taskDiff({ repo, mainBranch: "main", id: "T-5", merged: "deadbeef" });
  assert.equal(bad.source, "none");
});

test("патч больше лимита обрезается", async (t) => {
  const repo = await makeRepo(t);
  const { path: wt } = await ensureTaskWorktree(repo, "T-6");
  fs.writeFileSync(path.join(wt, "big.txt"), "x".repeat(79) + "\n".repeat(0) + ("\n" + "y".repeat(79)).repeat(PATCH_LIMIT / 40));
  await gitOk(wt, ["add", "-A"]);
  await gitOk(wt, ["commit", "-q", "-m", "big"]);
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-6" });
  assert.equal(d.truncated, true);
  assert.ok(Buffer.byteLength(d.patch) <= PATCH_LIMIT);
  assert.equal(d.files.length, 1);
  assert.equal(d.files[0]!.path, "big.txt");
  assert.ok(d.files[0]!.added! > 1000);
});
