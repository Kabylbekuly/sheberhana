import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sameLocks, ensureTaskWorktree } from "../src/git/worktree.ts";
import { execFileSync } from "node:child_process";

test("clone_paths clones both workspace folders and still runs setup", { skip: process.platform !== "darwin" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clone-workspace-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "app/web/node_modules"), { recursive: true });
  fs.mkdirSync(path.join(repo, "app/node_modules"), { recursive: true });
  fs.writeFileSync(path.join(repo, "app/package-lock.json"), "same");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  for (const relative of ["app/node_modules", "app/web/node_modules"]) fs.writeFileSync(path.join(repo, relative, "fixture"), "cloned");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture");
  const logs: string[] = [];
  const result = await ensureTaskWorktree(repo, "CLONE", {
    clone_paths: ["app/node_modules", "app/web/node_modules"], setup: "echo extra > extra.txt", log: (message) => logs.push(message),
  });
  assert.equal(result.setupError, undefined);
  assert.match(logs.join("\n"), /setup: успех/);
  assert.equal(fs.readFileSync(path.join(result.path, "extra.txt"), "utf8"), "extra\n");
  for (const relative of ["app/node_modules", "app/web/node_modules"]) assert.equal(fs.readFileSync(path.join(result.path, relative, "fixture"), "utf8"), "cloned");
});

test("workspace clone uses app lock, rejects changed or missing lock", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clone-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const wt = path.join(root, "wt");
  for (const dir of [repo, wt]) {
    fs.mkdirSync(path.join(dir, "app/web"), { recursive: true });
    fs.writeFileSync(path.join(dir, "app/package-lock.json"), "same");
  }
  assert.equal(sameLocks(repo, wt, "app/web/node_modules"), true);
  fs.writeFileSync(path.join(wt, "app/package-lock.json"), "different");
  assert.equal(sameLocks(repo, wt, "app/web/node_modules"), false);
  fs.rmSync(path.join(wt, "app/package-lock.json"));
  assert.equal(sameLocks(repo, wt, "app/web/node_modules"), false);
});
