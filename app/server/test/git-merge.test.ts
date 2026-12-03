import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitOk } from "../src/git/exec.ts";
import { mergeTaskBranch } from "../src/git/merge.ts";
import { branchExists, currentBranch, ensureTaskWorktree, headSha } from "../src/git/worktree.ts";

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mg-")));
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

async function taskCommit(repo: string, id: string, file: string, content: string): Promise<void> {
  const r = await ensureTaskWorktree(repo, id);
  fs.writeFileSync(path.join(r.path, file), content);
  await gitOk(r.path, ["add", "."]);
  await gitOk(r.path, ["commit", "-q", "-m", "work " + id]);
}

const okVerify = async () => ({ ok: true, output: "" });

test("обычная ветка вливается, ветка удалена", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "b.txt", "b\n");
  const r = await mergeTaskBranch({ repo, id: "T-1", title: "Заголовок", verify: okVerify });
  assert.equal(r.kind, "merged");
  assert.equal(r.kind === "merged" && r.sha, await headSha(repo, true));
  const msg = (await gitOk(repo, ["log", "-1", "--format=%s"])).stdout.trim();
  assert.equal(msg, "Merge task/T-1: Заголовок");
  assert.ok(fs.existsSync(path.join(repo, "b.txt")));
  assert.equal(await branchExists(repo, "task/T-1"), false);
});

test("конфликт: вторая ветка возвращается, основная не меняется", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "a.txt", "one\n");
  await taskCommit(repo, "T-2", "a.txt", "two\n");
  const r1 = await mergeTaskBranch({ repo, id: "T-1", title: "один", verify: okVerify });
  assert.equal(r1.kind, "merged");
  const before = await headSha(repo);
  const r2 = await mergeTaskBranch({ repo, id: "T-2", title: "два", verify: okVerify });
  assert.equal(r2.kind, "conflict");
  assert.match(r2.kind === "conflict" ? r2.detail : "", /conflict/i);
  assert.equal(await headSha(repo), before);
  assert.ok(await branchExists(repo, "task/T-2"));
});

test("verify не прошла: check_failed, основная не меняется", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "b.txt", "b\n");
  const before = await headSha(repo);
  let seen = "";
  const r = await mergeTaskBranch({
    repo,
    id: "T-1",
    title: "x",
    verify: async (dir) => {
      seen = dir;
      return { ok: false, output: "плохо" };
    },
  });
  assert.deepEqual(r, { kind: "check_failed", output: "плохо" });
  assert.ok(seen.endsWith(path.join("proj-wt", ".merge")));
  assert.equal(await headSha(repo), before);
  assert.ok(await branchExists(repo, "task/T-1"));
});

test("уже влитая ветка: already", async (t) => {
  const repo = await makeRepo(t);
  await gitOk(repo, ["branch", "task/T-1"]);
  const r = await mergeTaskBranch({ repo, id: "T-1", title: "x", verify: okVerify });
  assert.equal(r.kind, "already");
  assert.equal(r.kind === "already" && r.sha, await headSha(repo, true));
  assert.equal(await branchExists(repo, "task/T-1"), false);
});

test("нет ветки: no_branch", async (t) => {
  const repo = await makeRepo(t);
  const r = await mergeTaskBranch({ repo, id: "T-9", title: "x", verify: okVerify });
  assert.deepEqual(r, { kind: "no_branch" });
});

test("после конфликта следующее слияние в той же .merge проходит", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "a.txt", "one\n");
  await taskCommit(repo, "T-2", "a.txt", "two\n");
  await taskCommit(repo, "T-3", "c.txt", "c\n");
  assert.equal((await mergeTaskBranch({ repo, id: "T-1", title: "1", verify: okVerify })).kind, "merged");
  assert.equal((await mergeTaskBranch({ repo, id: "T-2", title: "2", verify: okVerify })).kind, "conflict");
  const r3 = await mergeTaskBranch({ repo, id: "T-3", title: "3", verify: okVerify });
  assert.equal(r3.kind, "merged");
  assert.ok(fs.existsSync(path.join(repo, "c.txt")));
  const st = (await gitOk(path.join(path.dirname(repo), "proj-wt", ".merge"), ["status", "--porcelain"])).stdout;
  assert.equal(st.trim(), "");
});

// Папка проекта ушла на старую ветку и держит там незакоммиченные правки (случай Kelisti 27.11.2026).
async function folderOnOldBranch(repo: string): Promise<void> {
  await gitOk(repo, ["branch", "old"]);
  fs.writeFileSync(path.join(repo, "m.txt"), "main\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "main ahead"]);
  await gitOk(repo, ["checkout", "-q", "old"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
  fs.writeFileSync(path.join(repo, "new.txt"), "untracked\n");
}

const refOf = async (repo: string, ref: string) => (await gitOk(repo, ["rev-parse", ref])).stdout.trim();
const status = async (dir: string) => (await gitOk(dir, ["status", "--porcelain"])).stdout;

test("папка на main: влито ff-only, target.via = ff", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "b.txt", "b\n");
  const r = await mergeTaskBranch({ repo, id: "T-1", title: "x", mainBranch: "main", verify: okVerify });
  assert.equal(r.kind, "merged");
  assert.deepEqual(r.kind === "merged" && r.target, { branch: "main", folder_branch: "main", via: "ff" });
  assert.ok(fs.existsSync(path.join(repo, "b.txt")));
});

test("папка на другой ветке с грязным деревом: её файлы целы, main продвинут ссылкой", async (t) => {
  const repo = await makeRepo(t);
  await folderOnOldBranch(repo);
  const oldSha = await refOf(repo, "refs/heads/old");
  const before = await status(repo);
  // ветка задачи — от main, а не от HEAD папки
  const wt = await ensureTaskWorktree(repo, "T-1", { base: "main" });
  assert.ok(fs.existsSync(path.join(wt.path, "m.txt")));
  fs.writeFileSync(path.join(wt.path, "b.txt"), "b\n");
  await gitOk(wt.path, ["add", "."]);
  await gitOk(wt.path, ["commit", "-q", "-m", "work"]);
  const mainBefore = await refOf(repo, "refs/heads/main");

  const r = await mergeTaskBranch({ repo, id: "T-1", title: "x", mainBranch: "main", verify: okVerify });
  assert.equal(r.kind, "merged");
  assert.deepEqual(r.kind === "merged" && r.target, { branch: "main", folder_branch: "old", via: "ref" });
  // main продвинулся и содержит задачу
  assert.notEqual(await refOf(repo, "refs/heads/main"), mainBefore);
  assert.equal(r.kind === "merged" && r.sha, (await gitOk(repo, ["rev-parse", "--short", "main"])).stdout.trim());
  assert.equal((await gitOk(repo, ["show", "main:b.txt"])).stdout, "b\n");
  assert.equal((await gitOk(repo, ["log", "-1", "--format=%s", "main"])).stdout.trim(), "Merge task/T-1: x");
  // папка проекта не тронута
  assert.equal(await currentBranch(repo), "old");
  assert.equal(await refOf(repo, "HEAD"), oldSha);
  assert.equal(await status(repo), before);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "dirty\n");
  assert.equal(fs.readFileSync(path.join(repo, "new.txt"), "utf8"), "untracked\n");
  assert.equal(fs.existsSync(path.join(repo, "b.txt")), false);
  // влитая ветка удалена, хотя в HEAD папки её нет
  assert.equal(await branchExists(repo, "task/T-1"), false);
});

test("main занята другим worktree: её папка не тронута, main продвинут ссылкой", async (t) => {
  const repo = await makeRepo(t);
  await gitOk(repo, ["checkout", "-q", "-b", "old"]);
  const other = path.join(path.dirname(repo), "other");
  await gitOk(repo, ["worktree", "add", "-q", other, "main"]);
  fs.writeFileSync(path.join(other, "a.txt"), "чужое\n");
  await taskCommit(repo, "T-1", "b.txt", "b\n");

  const r = await mergeTaskBranch({ repo, id: "T-1", title: "x", mainBranch: "main", verify: okVerify });
  assert.equal(r.kind, "merged");
  assert.equal(r.kind === "merged" && r.target?.via, "ref");
  assert.equal((await gitOk(repo, ["show", "main:b.txt"])).stdout, "b\n");
  assert.equal(fs.readFileSync(path.join(other, "a.txt"), "utf8"), "чужое\n");
  assert.equal(fs.existsSync(path.join(other, "b.txt")), false);
});

test("папка на другой ветке: конфликт не двигает main, уже влитая ветка — already", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "a.txt", "one\n");
  await taskCommit(repo, "T-2", "a.txt", "two\n");
  await gitOk(repo, ["checkout", "-q", "-b", "old"]);
  assert.equal((await mergeTaskBranch({ repo, id: "T-1", title: "1", mainBranch: "main", verify: okVerify })).kind, "merged");
  const mainSha = await refOf(repo, "refs/heads/main");
  assert.equal((await mergeTaskBranch({ repo, id: "T-2", title: "2", mainBranch: "main", verify: okVerify })).kind, "conflict");
  assert.equal(await refOf(repo, "refs/heads/main"), mainSha);
  await gitOk(repo, ["branch", "task/T-3", "main"]);
  const r = await mergeTaskBranch({ repo, id: "T-3", title: "3", mainBranch: "main", verify: okVerify });
  assert.equal(r.kind, "already");
  assert.equal(r.kind === "already" && r.target?.folder_branch, "old");
  assert.equal(await branchExists(repo, "task/T-3"), false);
  assert.equal(await currentBranch(repo), "old");
});

test("check_failed при папке на другой ветке: main и папка не меняются", async (t) => {
  const repo = await makeRepo(t);
  await folderOnOldBranch(repo);
  await ensureTaskWorktree(repo, "T-1", { base: "main" });
  await taskCommit(repo, "T-1", "b.txt", "b\n");
  const mainSha = await refOf(repo, "refs/heads/main");
  const before = await status(repo);
  const r = await mergeTaskBranch({ repo, id: "T-1", title: "x", mainBranch: "main", verify: async () => ({ ok: false, output: "нет" }) });
  assert.equal(r.kind, "check_failed");
  assert.equal(await refOf(repo, "refs/heads/main"), mainSha);
  assert.equal(await status(repo), before);
  assert.ok(await branchExists(repo, "task/T-1"));
});

test("нет основной ветки: ошибка, ветка задачи цела", async (t) => {
  const repo = await makeRepo(t);
  await taskCommit(repo, "T-1", "b.txt", "b\n");
  await assert.rejects(
    mergeTaskBranch({ repo, id: "T-1", title: "x", mainBranch: "trunk", verify: okVerify }),
    /нет основной ветки trunk/,
  );
  assert.ok(await branchExists(repo, "task/T-1"));
});

test("merge=union из .gitattributes: две ветки дописали по строке в конец index.ts — слияние без конфликта, обе строки есть", async (t) => {
  const repo = await makeRepo(t);
  const index = "app/shared/src/index.ts";
  fs.mkdirSync(path.join(repo, "app/shared/src"), { recursive: true });
  const base = 'export * from "./a.ts";\n';
  fs.writeFileSync(path.join(repo, index), base);
  // .gitattributes самого sheberhana: проверяем настоящий файл, а не копию правила
  fs.copyFileSync(path.join(import.meta.dirname, "../../../.gitattributes"), path.join(repo, ".gitattributes"));
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "index"]);
  await taskCommit(repo, "T-1", index, base + 'export * from "./b.ts";\n');
  await taskCommit(repo, "T-2", index, base + 'export * from "./c.ts";\n');
  assert.equal((await mergeTaskBranch({ repo, id: "T-1", title: "b", verify: okVerify })).kind, "merged");
  const r2 = await mergeTaskBranch({ repo, id: "T-2", title: "c", verify: okVerify });
  assert.equal(r2.kind, "merged");
  const merged = fs.readFileSync(path.join(repo, index), "utf8");
  for (const line of ["./a.ts", "./b.ts", "./c.ts"]) assert.ok(merged.includes(line), `${line} в ${merged}`);
  assert.doesNotMatch(merged, /<<<<<<<|>>>>>>>/);
});

test("без merge=union те же правки index.ts дают конфликт — union делает именно .gitattributes", async (t) => {
  const repo = await makeRepo(t);
  const base = 'export * from "./a.ts";\n';
  fs.writeFileSync(path.join(repo, "index.ts"), base);
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "index"]);
  await taskCommit(repo, "T-1", "index.ts", base + 'export * from "./b.ts";\n');
  await taskCommit(repo, "T-2", "index.ts", base + 'export * from "./c.ts";\n');
  assert.equal((await mergeTaskBranch({ repo, id: "T-1", title: "b", verify: okVerify })).kind, "merged");
  assert.equal((await mergeTaskBranch({ repo, id: "T-2", title: "c", verify: okVerify })).kind, "conflict");
});
