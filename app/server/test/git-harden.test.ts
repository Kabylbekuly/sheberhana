import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, gitOk, gitSync, safeGitArgs } from "../src/git/exec.ts";
import { taskDiff } from "../src/git/diff.ts";
import { mergeTaskBranch } from "../src/git/merge.ts";
import {
  addExamWorktree,
  branchExists,
  dropTaskWorktree,
  ensureTaskWorktree,
  examBranch,
  headSha,
  isClean,
  removeExamWorktree,
  removeTaskWorktree,
  taskWorktree,
  worktreeBase,
} from "../src/git/worktree.ts";
import { checkWorktreeGitFile } from "../src/git/worktree-check.ts";

// Git сервиса не исполняет подложенное агентом (SPR-62-SERVER-GIT_HARDEN): хуки, fsmonitor, внешний diff и textconv,
// окружение GIT_DIR/GIT_CONFIG_*, подменённый файл .git рабочей копии.

type T = { after: (fn: () => void) => void };

function tmp(t: T): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-gh-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function makeRepo(t: T): Promise<{ root: string; repo: string }> {
  const root = tmp(t);
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  return { root, repo };
}

/** Исполняемый скрипт, который дописывает своё имя в marker. */
function trap(dir: string, name: string, marker: string, extra = ""): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> ${JSON.stringify(marker)}\n${extra}`, { mode: 0o755 });
  return file;
}

const HOOKS = ["pre-commit", "post-commit", "post-checkout", "post-merge", "pre-merge-commit", "reference-transaction", "pre-push"];

/** Обычный git, без обёртки сервиса: показывает, что ловушка настоящая. */
function rawGit(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

test("хуки и core.fsmonitor не срабатывают: создание копии, коммит, status, слияние; обычный git их запускает", async (t) => {
  const { root, repo } = await makeRepo(t);
  const marker = path.join(root, "marker");
  for (const h of HOOKS) trap(path.join(repo, ".git", "hooks"), h, marker);
  const fsm = trap(root, "fsmonitor", marker);
  await gitOk(repo, ["config", "core.fsmonitor", fsm]);

  // контроль: без обёртки те же хуки и fsmonitor исполняются
  rawGit(repo, ["status", "--porcelain"]);
  fs.writeFileSync(path.join(repo, "c.txt"), "c\n");
  rawGit(repo, ["add", "c.txt"]);
  rawGit(repo, ["commit", "-q", "-m", "ctl"]);
  const ctl = fs.readFileSync(marker, "utf8");
  for (const name of ["fsmonitor", "pre-commit", "post-commit", "reference-transaction"]) assert.match(ctl, new RegExp(name));
  fs.rmSync(marker);

  const r = await ensureTaskWorktree(repo, "T-1");
  fs.writeFileSync(path.join(r.path, "b.txt"), "b\n");
  assert.equal(await isClean(r.path), false);
  await gitOk(r.path, ["add", "."]);
  await gitOk(r.path, ["commit", "-q", "-m", "work"]);
  assert.equal(await isClean(r.path), true);
  assert.equal(gitSync(r.path, ["status", "--porcelain"]), "");
  const m = await mergeTaskBranch({ repo, id: "T-1", title: "x", verify: async () => ({ ok: true, output: "" }) });
  assert.equal(m.kind, "merged");
  assert.ok(fs.existsSync(path.join(repo, "b.txt")));
  assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "");
});

test("diff: внешний diff и textconv не запускаются, show и log тоже с --no-ext-diff --no-textconv", async (t) => {
  const { root, repo } = await makeRepo(t);
  const marker = path.join(root, "marker");
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=evil\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "attrs"]);
  await gitOk(repo, ["config", "diff.external", trap(root, "ext", marker)]);
  await gitOk(repo, ["config", "diff.evil.textconv", trap(root, "conv", marker, "cat \"$1\"\n")]);
  const r = await ensureTaskWorktree(repo, "T-1");
  fs.writeFileSync(path.join(r.path, "a.txt"), "changed\n");
  await gitOk(r.path, ["commit", "-q", "-am", "edit"]);

  rawGit(r.path, ["diff", "main", "HEAD"]);
  assert.match(fs.readFileSync(marker, "utf8"), /ext/);
  fs.rmSync(marker);

  const d = await taskDiff({ repo, mainBranch: "main", id: "T-1" });
  assert.equal(d.source, "worktree");
  assert.match(d.patch, /\+changed/);
  await gitOk(r.path, ["show", "HEAD"]);
  await gitOk(r.path, ["log", "-p", "-1"]);
  assert.equal(fs.existsSync(marker), false);

  assert.deepEqual(safeGitArgs(["log", "-p", "-1"]).slice(4), ["log", "--no-ext-diff", "--no-textconv", "-p", "-1"]);
  assert.deepEqual(safeGitArgs(["show", "x"]).slice(4, 7), ["show", "--no-ext-diff", "--no-textconv"]);
  assert.deepEqual(safeGitArgs(["status"]), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "status"]);
});

test("окружение сервиса: GIT_DIR и GIT_CONFIG_* не доходят до git, явно переданные — доходят", async (t) => {
  const { root, repo } = await makeRepo(t);
  const evil = path.join(root, "evil");
  fs.mkdirSync(evil);
  await gitOk(evil, ["init", "-q", "-b", "main"]);
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  process.env.GIT_DIR = path.join(evil, ".git");
  process.env.GIT_WORK_TREE = evil;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "user.name";
  process.env.GIT_CONFIG_VALUE_0 = "Evil";
  process.env.GIT_CONFIG_PARAMETERS = "'user.email'='evil@example.com'";
  assert.equal((await gitOk(repo, ["rev-parse", "--show-toplevel"])).stdout.trim(), repo);
  assert.equal((await gitOk(repo, ["config", "user.name"])).stdout.trim(), "Test");
  assert.equal((await gitOk(repo, ["config", "user.email"])).stdout.trim(), "t@example.com");
  assert.equal(gitSync(repo, ["config", "user.name"])?.trim(), "Test");
  // с пределом (другой путь запуска) — так же
  assert.equal((await git(repo, ["config", "user.name"], { timeoutMs: 10_000 })).stdout.trim(), "Test");
  const explicit = await git(repo, ["config", "user.name"], { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Явно" } });
  assert.equal(explicit.stdout.trim(), "Явно");
});

/** Подложенный репозиторий с хуком и fsmonitor: куда агент направит .git своей копии. */
async function evilGitDir(root: string, marker: string): Promise<string> {
  const evil = path.join(root, "evil");
  fs.mkdirSync(evil);
  rawGit(evil, ["init", "-q", "-b", "main"]);
  for (const h of HOOKS) trap(path.join(evil, ".git", "hooks"), h, marker);
  rawGit(evil, ["config", "core.fsmonitor", trap(root, "fsmonitor", marker)]);
  return path.join(evil, ".git");
}

test("подменённый .git рабочей копии: status, diff, коммит, удаление и слияние отказывают, ничего не исполнено", async (t) => {
  const { root, repo } = await makeRepo(t);
  const marker = path.join(root, "marker");
  const r = await ensureTaskWorktree(repo, "T-1");
  fs.writeFileSync(path.join(r.path, "b.txt"), "b\n");
  await gitOk(r.path, ["add", "."]);
  await gitOk(r.path, ["commit", "-q", "-m", "work"]);
  const gitFile = path.join(r.path, ".git");
  const good = fs.readFileSync(gitFile, "utf8");
  assert.equal(checkWorktreeGitFile(r.path), null);
  fs.writeFileSync(gitFile, `gitdir: ${await evilGitDir(root, marker)}\n`);

  await assert.rejects(isClean(r.path), /файл \.git рабочей копии T-1 изменён/);
  const st = await git(r.path, ["status"]);
  assert.equal(st.code, 128);
  assert.match(st.stderr, /рабочей копии T-1 изменён/);
  assert.equal(gitSync(r.path, ["status", "--porcelain"]), null);
  await assert.rejects(gitOk(r.path, ["commit", "--allow-empty", "-q", "-m", "x"]), /изменён/);
  // дифф задачи берётся из ветки в папке проекта, а не через подменённую копию
  const d = await taskDiff({ repo, mainBranch: "main", id: "T-1" });
  assert.equal(d.source, "branch");
  const before = await headSha(repo);
  await assert.rejects(
    mergeTaskBranch({ repo, id: "T-1", title: "x", verify: async () => ({ ok: true, output: "" }) }),
    /файл \.git рабочей копии T-1 изменён/,
  );
  assert.equal(await headSha(repo), before);
  await assert.rejects(removeTaskWorktree(repo, "T-1", "main"), /изменён/);
  assert.ok(fs.existsSync(r.path), "копия не удалена");
  assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "");

  // .git — папка, нет файла, лишняя строка, commondir в чужую папку
  fs.rmSync(gitFile);
  assert.match(checkWorktreeGitFile(r.path) ?? "", /его нет/);
  fs.mkdirSync(gitFile);
  assert.match(checkWorktreeGitFile(r.path) ?? "", /папка/);
  fs.rmSync(gitFile, { recursive: true });
  fs.writeFileSync(gitFile, good + "gitdir: /tmp\n");
  assert.match(checkWorktreeGitFile(r.path) ?? "", /не одна строка/);
  fs.writeFileSync(gitFile, good);
  assert.equal(checkWorktreeGitFile(r.path), null);
  const wtDir = good.slice("gitdir: ".length).trim();
  const commondir = path.join(wtDir, "commondir");
  const cdText = fs.readFileSync(commondir, "utf8");
  fs.writeFileSync(commondir, path.join(root, "evil", ".git") + "\n");
  assert.match(checkWorktreeGitFile(r.path) ?? "", /commondir/);
  fs.writeFileSync(commondir, cdText);

  // восстановленный файл — всё снова работает, слияние проходит
  assert.equal(await isClean(r.path), true);
  const m = await mergeTaskBranch({ repo, id: "T-1", title: "x", verify: async () => ({ ok: true, output: "" }) });
  assert.equal(m.kind, "merged");
  assert.equal(fs.existsSync(marker), false);
});

test("подменённый .git: dropTaskWorktree и removeExamWorktree отказывают, копии на месте; восстановленный — удаляются", async (t) => {
  const { root, repo } = await makeRepo(t);
  const marker = path.join(root, "marker");
  const r = await ensureTaskWorktree(repo, "T-1");
  const exam = await addExamWorktree(repo, 7, "T-1", "main");
  const evil = await evilGitDir(root, marker);
  for (const wt of [r.path, exam]) {
    const gitFile = path.join(wt, ".git");
    const good = fs.readFileSync(gitFile, "utf8");
    assert.match(good, /^gitdir: /);
    fs.writeFileSync(gitFile, `gitdir: ${evil}\n`);
  }
  await assert.rejects(dropTaskWorktree(repo, "T-1"), /файл \.git рабочей копии T-1 изменён/);
  assert.ok(fs.existsSync(r.path), "копия задачи не удалена");
  await assert.rejects(removeExamWorktree(repo, 7, "T-1"), /файл \.git рабочей копии .*изменён/);
  assert.ok(fs.existsSync(exam), "копия экзамена не удалена");
  assert.ok(await branchExists(repo, examBranch(7, "T-1")), "ветка экзамена не удалена");
  assert.equal(fs.existsSync(marker), false);

  for (const wt of [r.path, exam]) {
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", path.basename(wt))}\n`);
  }
  await dropTaskWorktree(repo, "T-1");
  assert.equal(fs.existsSync(r.path), false);
  await removeExamWorktree(repo, 7, "T-1");
  assert.equal(fs.existsSync(exam), false);
});

test(".git копии: симлинк, gitdir в несуществующую папку, нет права чтения — текст отказа, не исключение", async (t) => {
  const { root, repo } = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-1");
  const gitFile = path.join(r.path, ".git");
  const good = fs.readFileSync(gitFile, "utf8");

  // симлинк на файл с той же правильной строкой — всё равно отказ: подменить цель агент может в любой момент
  const copy = path.join(root, "gitfile");
  fs.writeFileSync(copy, good);
  fs.rmSync(gitFile);
  fs.symlinkSync(copy, gitFile);
  assert.match(checkWorktreeGitFile(r.path) ?? "", /это не обычный файл/);
  fs.rmSync(gitFile);

  fs.writeFileSync(gitFile, `gitdir: ${path.join(repo, ".git", "worktrees", "nope")}\n`);
  assert.match(checkWorktreeGitFile(r.path) ?? "", /gitdir указывает в несуществующую папку/);

  fs.writeFileSync(gitFile, good);
  assert.equal(checkWorktreeGitFile(r.path), null);
  fs.chmodSync(gitFile, 0o000);
  let readable = true;
  try {
    fs.readFileSync(gitFile);
  } catch {
    readable = false;
  }
  if (readable) {
    t.diagnostic("файл читается и без права (root) — ветку EACCES не проверить");
  } else {
    assert.match(checkWorktreeGitFile(r.path) ?? "", /изменён \(не прочитать: EACCES\)/);
    assert.equal(gitSync(r.path, ["status", "--porcelain"]), null);
    const st = await git(r.path, ["status"]);
    assert.equal(st.code, 128);
    assert.match(st.stderr, /EACCES/);
  }
  fs.chmodSync(gitFile, 0o644);
});

test("проверка .git касается только копий сервиса <проект>-wt/<имя>; папка проекта и чужие папки — как раньше", async (t) => {
  const { root, repo } = await makeRepo(t);
  assert.equal(checkWorktreeGitFile(repo), null);
  assert.equal(checkWorktreeGitFile(root), null);
  // в -wt лежит папка, а репозитория рядом нет — не копия сервиса
  const lone = path.join(root, "nothing-wt", "x");
  fs.mkdirSync(lone, { recursive: true });
  assert.equal(checkWorktreeGitFile(lone), null);
  // копия сервиса без .git — отказ (git ушёл бы искать репозиторий выше)
  const bare = path.join(worktreeBase(repo), "T-9");
  fs.mkdirSync(bare, { recursive: true });
  assert.match(checkWorktreeGitFile(bare) ?? "", /его нет/);
  // копии ещё нет — проверять нечего
  assert.equal(checkWorktreeGitFile(taskWorktree(repo, "T-404")), null);
});

test("глобальная настройка владельца работает: имя и почта в коммите слияния, глобальный фильтр", async (t) => {
  const root = tmp(t);
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  fs.writeFileSync(
    path.join(home, ".gitconfig"),
    "[user]\n\tname = Владелец\n\temail = owner@example.com\n[filter \"up\"]\n\tsmudge = tr a-z A-Z\n\tclean = cat\n",
  );
  const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    process.env.HOME = saved.HOME;
    if (saved.XDG === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.XDG;
  });
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.up filter=up\n");
  fs.writeFileSync(path.join(repo, "x.up"), "hello\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const r = await ensureTaskWorktree(repo, "T-1");
  // фильтр из глобальной настройки исполнился при выгрузке копии
  assert.equal(fs.readFileSync(path.join(r.path, "x.up"), "utf8"), "HELLO\n");
  fs.writeFileSync(path.join(r.path, "b.txt"), "b\n");
  await gitOk(r.path, ["add", "b.txt"]);
  await gitOk(r.path, ["commit", "-q", "-m", "work"]);
  const m = await mergeTaskBranch({ repo, id: "T-1", title: "x", verify: async () => ({ ok: true, output: "" }) });
  assert.equal(m.kind, "merged");
  const who = (await gitOk(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%s"])).stdout.trim();
  assert.equal(who, "Владелец <owner@example.com>|Владелец <owner@example.com>|Merge task/T-1: x");
});
