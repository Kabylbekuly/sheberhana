import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree, removeTaskWorktree } from "../src/git/worktree.ts";
import type { EngineJob } from "../src/engines/types.ts";
import { workerPrompt } from "../src/runner/worker.ts";

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-stale-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  return repo;
}

async function mainCommit(repo: string, file: string, content: string): Promise<void> {
  fs.writeFileSync(path.join(repo, file), content);
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "main " + file]);
}

/** Старая попытка: ветка есть, папки нет. */
async function oldAttempt(repo: string, id: string, own?: { file: string; content: string }): Promise<void> {
  const r = await ensureTaskWorktree(repo, id, { base: "main" });
  if (own) {
    fs.writeFileSync(path.join(r.path, own.file), own.content);
    await gitOk(r.path, ["add", "."]);
    await gitOk(r.path, ["commit", "-q", "-m", "work"]);
  }
  await gitOk(repo, ["worktree", "remove", "--force", r.path]);
}

test("пустая старая ветка пересоздаётся от main", async (t) => {
  const repo = await makeRepo(t);
  await oldAttempt(repo, "T-1");
  await mainCommit(repo, "b.txt", "b\n");
  await mainCommit(repo, "c.txt", "c\n");
  const r = await ensureTaskWorktree(repo, "T-1", { base: "main" });
  assert.deepEqual(r.refreshed, { mode: "reset", behind: 2 });
  assert.equal(r.conflict, undefined);
  assert.ok(fs.existsSync(path.join(r.path, "c.txt")));
  const head = (await gitOk(r.path, ["rev-parse", "HEAD"])).stdout;
  assert.equal(head, (await gitOk(repo, ["rev-parse", "main"])).stdout);
});

test("ветка со своими коммитами получает main слиянием", async (t) => {
  const repo = await makeRepo(t);
  await oldAttempt(repo, "T-2", { file: "own.txt", content: "own\n" });
  await mainCommit(repo, "b.txt", "b\n");
  const r = await ensureTaskWorktree(repo, "T-2", { base: "main" });
  assert.deepEqual(r.refreshed, { mode: "merge", behind: 1 });
  assert.equal(r.conflict, undefined);
  assert.ok(fs.existsSync(path.join(r.path, "own.txt")));
  assert.ok(fs.existsSync(path.join(r.path, "b.txt")));
  assert.equal((await gitOk(r.path, ["status", "--porcelain"])).stdout.trim(), "");
});

test("конфликт с main виден сразу, копия чистая и без слияния в процессе", async (t) => {
  const repo = await makeRepo(t);
  await oldAttempt(repo, "T-3", { file: "a.txt", content: "task\n" });
  await mainCommit(repo, "a.txt", "main\n");
  const r = await ensureTaskWorktree(repo, "T-3", { base: "main" });
  assert.ok(r.conflict && r.conflict.length > 0);
  assert.equal(r.refreshed, undefined);
  assert.equal((await gitOk(r.path, ["status", "--porcelain"])).stdout.trim(), "");
  assert.equal(fs.readFileSync(path.join(r.path, "a.txt"), "utf8"), "task\n");
});

test("задание исполнителя: предупреждение о конфликте только когда он есть", () => {
  const job = { agent: "dev-1", taskId: "T-3", taskFile: "/t.md", cwd: "/wt", allowedCommands: [] } as unknown as EngineJob;
  assert.ok(!workerPrompt(job, "h", "").includes("конфликт с main"));
  assert.ok(workerPrompt(job, "h", "", "", "", "ВНИМАНИЕ: в ветке конфликт с main (x)").includes("конфликт с main"));
});

test("ветка не отстаёт — ничего не обновляется", async (t) => {
  const repo = await makeRepo(t);
  await oldAttempt(repo, "T-4", { file: "own.txt", content: "own\n" });
  const r = await ensureTaskWorktree(repo, "T-4", { base: "main" });
  assert.equal(r.refreshed, undefined);
  assert.equal(r.conflict, undefined);
  await removeTaskWorktree(repo, "T-4");
});
