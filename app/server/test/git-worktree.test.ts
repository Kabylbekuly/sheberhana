import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitOk } from "../src/git/exec.ts";
import {
  branchExists,
  ensureReviewWorktree,
  ensureTaskWorktree,
  isClean,
  removeTaskWorktree,
  taskWorktree,
} from "../src/git/worktree.ts";

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-wt-")));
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

test("клон: одинаковый lock пропускает setup; разный, отсутствующий, сбой cp и небезопасный путь — setup", async (t) => {
  const repo = await makeRepo(t);
  fs.writeFileSync(path.join(repo, ".gitignore"), "deps/\n");
  fs.writeFileSync(path.join(repo, "package-lock.json"), "lock-v1");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-qm", "lock"]);
  fs.mkdirSync(path.join(repo, "deps"));
  fs.writeFileSync(path.join(repo, "deps", "module"), "data");
  const bin = path.join(path.dirname(repo), "bin");
  fs.mkdirSync(bin);
  // Эмуляция cp -cR позволяет проверить контракт и на файловых системах без CoW.
  const cp = path.join(bin, "cp");
  fs.writeFileSync(cp, '#!/bin/sh\n[ "$1" = "-cR" ] || exit 42\nshift\nexec /bin/cp -R "$@"\n', { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const logs: string[] = [];
  const opts = { clone_paths: ["deps"], setup: "echo setup > setup.txt", log: (s: string) => logs.push(s) };
  const same = await ensureTaskWorktree(repo, "C-1", opts);
  assert.equal(fs.readFileSync(path.join(same.path, "deps/module"), "utf8"), "data");
  assert.ok(fs.existsSync(path.join(same.path, "setup.txt")), "setup выполняется и после успешного клона");
  assert.ok(logs.some((s) => s.includes("setup: начало (после клона deps)")));
  fs.writeFileSync(path.join(repo, "package-lock.json"), "lock-v2");
  const different = await ensureTaskWorktree(repo, "C-2", opts);
  assert.ok(fs.existsSync(path.join(different.path, "setup.txt")));
  fs.unlinkSync(path.join(repo, "package-lock.json"));
  const missing = await ensureTaskWorktree(repo, "C-3", opts);
  assert.ok(fs.existsSync(path.join(missing.path, "setup.txt")));
  fs.writeFileSync(path.join(repo, "package-lock.json"), "lock-v1");
  const partial = await ensureTaskWorktree(repo, "C-PART", { ...opts, clone_paths: ["deps", "missing"] });
  assert.ok(fs.existsSync(path.join(partial.path, "setup.txt")), "нужны все клоны");
  fs.symlinkSync(path.join(repo, "deps"), path.join(repo, "linked"));
  const linked = await ensureTaskWorktree(repo, "C-LINK", { ...opts, clone_paths: ["linked"] });
  assert.ok(fs.existsSync(path.join(linked.path, "setup.txt")));
  assert.equal(fs.existsSync(path.join(linked.path, "linked")), false);
  fs.writeFileSync(cp, '#!/bin/sh\necho unsupported >&2\nexit 1\n', { mode: 0o755 });
  const failed = await ensureTaskWorktree(repo, "C-4", opts);
  assert.equal(failed.setupError, undefined);
  assert.ok(fs.existsSync(path.join(failed.path, "setup.txt")));
  assert.ok(logs.some((s) => s.includes("unsupported")));
  for (const [i, p] of ["../deps", "a.txt", "missing", ".git"].entries()) {
    const r = await ensureTaskWorktree(repo, `C-B${i}`, { ...opts, clone_paths: [p] });
    assert.ok(fs.existsSync(path.join(r.path, "setup.txt")));
  }
});

test("копия создаётся вместе с веткой, повторный вызов не падает", async (t) => {
  const repo = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-1");
  assert.equal(r.created, true);
  assert.equal(r.path, path.join(path.dirname(repo), "proj-wt", "T-1"));
  assert.ok(fs.existsSync(path.join(r.path, "a.txt")));
  assert.ok(await branchExists(repo, "task/T-1"));
  const again = await ensureTaskWorktree(repo, "T-1");
  assert.equal(again.created, false);
  assert.equal(again.path, r.path);
});

test("копия для существующей ветки создаётся снова после удаления папки", async (t) => {
  const repo = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-2");
  fs.rmSync(r.path, { recursive: true, force: true });
  await gitOk(repo, ["worktree", "prune"]);
  const again = await ensureTaskWorktree(repo, "T-2");
  assert.equal(again.created, true);
  assert.ok(fs.existsSync(path.join(again.path, "a.txt")));
});

test("setup запускается в копии", async (t) => {
  const repo = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-3", { setup: "echo ok > setup.txt" });
  assert.equal(r.setupError, undefined);
  assert.equal(fs.readFileSync(path.join(r.path, "setup.txt"), "utf8"), "ok\n");
});

test("ошибка setup возвращается в setupError", async (t) => {
  const repo = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-4", { setup: "echo плохо >&2; exit 3" });
  assert.equal(r.created, true);
  assert.match(r.setupError ?? "", /плохо/);
});

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function waitGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40 && !gone(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return gone(pid);
}

test("зависший setup гасится по пределу: setupError с хвостом вывода, внук погашен", async (t) => {
  const repo = await makeRepo(t);
  const pidFile = path.join(path.dirname(repo), "g.pid");
  const t0 = Date.now();
  const r = await ensureTaskWorktree(repo, "T-H1", {
    setup: `echo ставлю пакеты; sleep 600 & echo $! > ${pidFile}; wait`,
    setupTimeoutMs: 300,
  });
  assert.ok(Date.now() - t0 < 5000, "настройка закончилась вовремя");
  assert.equal(r.created, true);
  assert.equal(r.stopped, undefined);
  assert.match(r.setupError ?? "", /^настройка рабочей копии не уложилась в 0\.01 мин: ставлю пакеты$/);
  assert.equal(fs.existsSync(r.path), false, "свежая недоподготовленная копия убрана");
  assert.equal(await branchExists(repo, "task/T-H1"), true);
  assert.ok(await waitGone(Number(fs.readFileSync(pidFile, "utf8"))), "процесс внука погашен");
});

test("остановка посреди setup: копия убрана, ветка цела, повторное взятие настраивает заново", async (t) => {
  const repo = await makeRepo(t);
  const pidFile = path.join(path.dirname(repo), "g.pid");
  const ac = new AbortController();
  const p = ensureTaskWorktree(repo, "T-H2", { setup: `sleep 600 & echo $! > ${pidFile}; wait`, signal: ac.signal });
  for (let i = 0; i < 300 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  ac.abort();
  const r = await p;
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.stopped, true);
  assert.equal(r.setupError, undefined);
  assert.equal(fs.existsSync(r.path), false);
  assert.ok(await branchExists(repo, "task/T-H2"));
  assert.ok(await waitGone(Number(fs.readFileSync(pidFile, "utf8"))));
  const again = await ensureTaskWorktree(repo, "T-H2", { setup: "echo ok > setup.txt" });
  assert.equal(again.created, true);
  assert.equal(fs.readFileSync(path.join(again.path, "setup.txt"), "utf8"), "ok\n");
});

test("копия проверяющего: без ветки — ошибка, с веткой — создаётся", async (t) => {
  const repo = await makeRepo(t);
  const wt = taskWorktree(repo, "T-5");
  await assert.rejects(
    ensureReviewWorktree(repo, "T-5"),
    new Error("проверить нельзя: нет рабочей копии " + wt + " и ветки task/T-5"),
  );
  await gitOk(repo, ["branch", "task/T-5"]);
  assert.equal(await ensureReviewWorktree(repo, "T-5"), wt);
  assert.ok(fs.existsSync(path.join(wt, "a.txt")));
});

test("isClean до и после правки", async (t) => {
  const repo = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-6");
  assert.equal(await isClean(r.path), true);
  fs.writeFileSync(path.join(r.path, "b.txt"), "b\n");
  assert.equal(await isClean(r.path), false);
});

test("ветка задачи — от base, а не от HEAD папки; без такой ветки — от HEAD", async (t) => {
  const repo = await makeRepo(t);
  await gitOk(repo, ["checkout", "-q", "-b", "old"]);
  fs.writeFileSync(path.join(repo, "old.txt"), "old\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "old"]);
  const main = (await gitOk(repo, ["rev-parse", "main"])).stdout.trim();
  const old = (await gitOk(repo, ["rev-parse", "old"])).stdout.trim();
  const r = await ensureTaskWorktree(repo, "T-8", { base: "main" });
  assert.equal((await gitOk(repo, ["rev-parse", "task/T-8"])).stdout.trim(), main);
  assert.equal(fs.existsSync(path.join(r.path, "old.txt")), false);
  await ensureTaskWorktree(repo, "T-9", { base: "trunk" });
  assert.equal((await gitOk(repo, ["rev-parse", "task/T-9"])).stdout.trim(), old);
});

test("removeTaskWorktree с mainBranch: влитую в main ветку удаляет, невлитую оставляет", async (t) => {
  const repo = await makeRepo(t);
  await ensureTaskWorktree(repo, "T-10", { base: "main" });
  const r = await ensureTaskWorktree(repo, "T-11", { base: "main" });
  fs.writeFileSync(path.join(r.path, "x.txt"), "x\n");
  await gitOk(r.path, ["add", "."]);
  await gitOk(r.path, ["commit", "-q", "-m", "x"]);
  await gitOk(repo, ["checkout", "-q", "-b", "old"]);
  await removeTaskWorktree(repo, "T-10", "main");
  await removeTaskWorktree(repo, "T-11", "main");
  assert.equal(await branchExists(repo, "task/T-10"), false);
  assert.ok(await branchExists(repo, "task/T-11"));
});

test("removeTaskWorktree удаляет копию и влитую ветку, повтор молча проходит", async (t) => {
  const repo = await makeRepo(t);
  const r = await ensureTaskWorktree(repo, "T-7");
  await removeTaskWorktree(repo, "T-7");
  assert.equal(fs.existsSync(r.path), false);
  assert.equal(await branchExists(repo, "task/T-7"), false);
  await removeTaskWorktree(repo, "T-7");
});

test("setup: env с путём основной копии (с пробелами), лог начала/вывода/успеха, без окружения", async (t) => {
  const repo = await makeRepo(t);
  const spaced = path.join(path.dirname(repo), "my proj");
  fs.renameSync(repo, spaced);
  await gitOk(spaced, ["worktree", "prune"]);
  fs.writeFileSync(path.join(spaced, ".env"), "SECRET=hunter2\n");
  const logs: string[] = [];
  const r = await ensureTaskWorktree(spaced, "S-1", {
    setup: 'cp "$SHEBERHANA_PROJECT_ROOT/.env" .env && echo готово', log: (m) => logs.push(m),
  });
  assert.equal(r.setupError, undefined);
  assert.equal(fs.readFileSync(path.join(r.path, ".env"), "utf8"), "SECRET=hunter2\n");
  assert.ok(logs[0]?.startsWith("setup: начало"));
  assert.ok(logs.some((m) => /^setup: успех .*: готово$/.test(m)), logs.join("\n"));
  assert.ok(!logs.join("\n").includes("hunter2"));
  assert.ok(!fs.existsSync(path.join(path.dirname(r.path), ".setup", "S-1")), "отметка снята после успеха");
});

test("setup: пустая команда отключает шаг, лога setup нет", async (t) => {
  const repo = await makeRepo(t);
  const logs: string[] = [];
  const r = await ensureTaskWorktree(repo, "S-2", { setup: "   ", log: (m) => logs.push(m) });
  assert.equal(r.setupError, undefined);
  assert.deepEqual(logs, []);
});

test("setup: сбой без вывода — код в причине; копия убрана, ветка цела; повтор с исправленной командой", async (t) => {
  const repo = await makeRepo(t);
  const logs: string[] = [];
  const bad = await ensureTaskWorktree(repo, "S-3", { setup: "exit 7", log: (m) => logs.push(m) });
  assert.equal(bad.setupError, "setup завершился с кодом 7");
  assert.ok(logs.some((m) => m.startsWith("setup: ошибка") && m.includes("кодом 7")));
  assert.equal(fs.existsSync(taskWorktree(repo, "S-3")), false);
  assert.equal(await branchExists(repo, "task/S-3"), true);
  const ok = await ensureTaskWorktree(repo, "S-3", { setup: "echo fixed > f.txt" });
  assert.equal(ok.created, true);
  assert.equal(ok.setupError, undefined);
  assert.equal(fs.readFileSync(path.join(ok.path, "f.txt"), "utf8"), "fixed\n");
  const again = await ensureTaskWorktree(repo, "S-3", { setup: "exit 9" });
  assert.deepEqual(again, { path: ok.path, created: false });
  assert.ok(fs.existsSync(path.join(ok.path, "f.txt")), "готовая копия не тронута");
});

test("setup: если убрать сорванную копию не удалось, повтор не считает её готовой", async (t) => {
  const repo = await makeRepo(t);
  const wt = taskWorktree(repo, "S-4");
  // имитация остатка: копия есть, отметка сорванной подготовки есть
  const first = await ensureTaskWorktree(repo, "S-4", { setup: "echo ok > ok.txt" });
  assert.equal(first.setupError, undefined);
  fs.mkdirSync(path.join(path.dirname(wt), ".setup"), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(wt), ".setup", "S-4"), "x\n");
  const r = await ensureTaskWorktree(repo, "S-4", { setup: "echo again > again.txt" });
  assert.equal(r.created, true, "остаток убран и копия собрана заново");
  assert.ok(fs.existsSync(path.join(r.path, "again.txt")));
  assert.equal(fs.existsSync(path.join(path.dirname(wt), ".setup", "S-4")), false);
});
