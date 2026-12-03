import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, gitOk, run, type ExecResult, type RunOpts } from "../src/git/exec.ts";
import { commitFileOnMain, RELEASE_GIT_TIMEOUT_MS } from "../src/git/release-commit.ts";
import { worktreeBase } from "../src/git/worktree.ts";

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-rc-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), "# Изменения\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  return repo;
}

const sha = async (repo: string, ref: string) => (await gitOk(repo, ["rev-parse", ref])).stdout.trim();
const releaseDir = (repo: string) => path.join(worktreeBase(repo), ".release");
const worktrees = async (repo: string) => (await gitOk(repo, ["worktree", "list", "--porcelain"])).stdout;

test("основная ветка выгружена в папке проекта: один коммит поверх старого main, файл в рабочем дереве", async (t) => {
  const repo = await makeRepo(t);
  const old = await sha(repo, "main");
  let seen: string | null | undefined;
  const r = await commitFileOnMain({
    repo, main: "main", file: "CHANGELOG.md", message: "Release v0.2.0",
    update: (cur) => { seen = cur; return cur + "\n## 0.2.0\n- новое\n"; },
  });
  assert.equal(seen, "# Изменения\n");
  assert.equal(r.changed, true);
  assert.equal(r.sha, await sha(repo, "main"));
  assert.equal(await sha(repo, "main^"), old);
  assert.equal((await gitOk(repo, ["rev-list", "--count", `${old}..main`])).stdout.trim(), "1");
  assert.equal((await gitOk(repo, ["log", "-1", "--format=%s", "main"])).stdout.trim(), "Release v0.2.0");
  assert.equal((await gitOk(repo, ["show", "--name-only", "--format=", "main"])).stdout.trim(), "CHANGELOG.md");
  assert.equal(fs.readFileSync(path.join(repo, "CHANGELOG.md"), "utf8"), "# Изменения\n\n## 0.2.0\n- новое\n");
  assert.equal((await gitOk(repo, ["status", "--porcelain"])).stdout, "");
  assert.equal(fs.existsSync(releaseDir(repo)), false);
  assert.doesNotMatch(await worktrees(repo), /\.release/);
});

test("основная ветка не выгружена: сдвиг ссылки, рабочее дерево папки не тронуто", async (t) => {
  const repo = await makeRepo(t);
  await gitOk(repo, ["checkout", "-q", "-b", "side"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "моя правка\n");
  const old = await sha(repo, "main");
  const r = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release v1", update: () => "новое\n" });
  assert.equal(r.changed, true);
  assert.equal(await sha(repo, "main"), r.sha);
  assert.equal(await sha(repo, "main^"), old);
  assert.equal((await gitOk(repo, ["show", "main:CHANGELOG.md"])).stdout, "новое\n");
  // папка осталась на side, с прежним файлом и незакоммиченной правкой
  assert.equal((await gitOk(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim(), "side");
  assert.equal(fs.readFileSync(path.join(repo, "CHANGELOG.md"), "utf8"), "# Изменения\n");
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "моя правка\n");
  assert.equal(await sha(repo, "side"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
});

test("то же содержимое: коммита нет, повторный вызов тоже без коммита", async (t) => {
  const repo = await makeRepo(t);
  const update = (cur: string | null) => (cur ?? "").includes("## 0.2.0") ? (cur ?? "") : cur + "## 0.2.0\n";
  const first = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update });
  assert.equal(first.changed, true);
  const second = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update });
  assert.deepEqual(second, { sha: first.sha, changed: false });
  assert.equal(await sha(repo, "main"), first.sha);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
});

test("то же содержимое, а main ушёл дальше коммита раздела: changed false и sha — текущий main, коммита нет", async (t) => {
  const repo = await makeRepo(t);
  const update = (cur: string | null) => (cur ?? "").includes("## 0.2.0") ? (cur ?? "") : cur + "## 0.2.0\n";
  const first = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update });
  fs.writeFileSync(path.join(repo, "a.txt"), "после релиза\n");
  await gitOk(repo, ["commit", "-q", "-am", "later"]);
  const later = await sha(repo, "main");
  const second = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update });
  assert.deepEqual(second, { sha: later, changed: false });
  assert.equal(await sha(repo, "main^"), first.sha);
  assert.equal(await sha(repo, "main"), later);
});

async function commitSymlink(repo: string, name: string, to: string): Promise<void> {
  fs.rmSync(path.join(repo, name), { recursive: true, force: true });
  fs.symlinkSync(to, path.join(repo, name));
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "link " + name]);
}

test("файл на main — символьная ссылка: ошибка до update, запись по ссылке не идёт, main на месте", async (t) => {
  const repo = await makeRepo(t);
  const outside = path.join(path.dirname(repo), "outside.md");
  fs.writeFileSync(outside, "чужой файл\n");
  await commitSymlink(repo, "CHANGELOG.md", outside);
  const old = await sha(repo, "main");
  let called = false;
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "m", update: () => { called = true; return "взлом\n"; } }),
    /«CHANGELOG\.md» на основной ветке — не обычный файл \(режим 120000\)/,
  );
  assert.equal(called, false);
  assert.equal(fs.readFileSync(outside, "utf8"), "чужой файл\n");
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
});

test("папка пути на main — символьная ссылка наружу: ошибка, файл снаружи не создан, .release убрана", async (t) => {
  const repo = await makeRepo(t);
  const outsideDir = path.join(path.dirname(repo), "outside-dir");
  fs.mkdirSync(outsideDir);
  await commitSymlink(repo, "docs", outsideDir);
  const old = await sha(repo, "main");
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "docs/CHANGELOG.md", message: "m", update: () => "взлом\n" }),
    /«docs» на основной ветке — символьная ссылка, запись отклонена/,
  );
  assert.equal(fs.existsSync(path.join(outsideDir, "CHANGELOG.md")), false);
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
  assert.doesNotMatch(await worktrees(repo), /\.release/);
});

test("путь — папка на main: ошибка «не обычный файл», main на месте", async (t) => {
  const repo = await makeRepo(t);
  fs.mkdirSync(path.join(repo, "docs"));
  fs.writeFileSync(path.join(repo, "docs", "x.md"), "x\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "docs"]);
  const old = await sha(repo, "main");
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "docs", message: "m", update: () => "x" }),
    /«docs» на основной ветке — не обычный файл \(режим 040000\)/,
  );
  assert.equal(await sha(repo, "main"), old);
});

test("часть пути на main — файл, а не папка: ошибка «не папка», main на месте", async (t) => {
  const repo = await makeRepo(t);
  const old = await sha(repo, "main");
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "a.txt/CHANGELOG.md", message: "m", update: () => "x" }),
    /«a\.txt» на основной ветке — не папка, запись отклонена/,
  );
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
});

test("исполняемый файл: режим 100755 сохраняется в коммите", async (t) => {
  const repo = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "run.sh"), "#!/bin/sh\n");
  fs.chmodSync(path.join(repo, "run.sh"), 0o755);
  await gitOk(repo, ["add", "run.sh"]);
  await gitOk(repo, ["commit", "-q", "-m", "sh"]);
  const r = await commitFileOnMain({ repo, main: "main", file: "run.sh", message: "m", update: (c) => c + "echo hi\n" });
  assert.equal(r.changed, true);
  assert.match((await gitOk(repo, ["ls-tree", "main", "--", "run.sh"])).stdout, /^100755 /);
  assert.equal((await gitOk(repo, ["diff", "--summary", "main^", "main"])).stdout.trim(), "");
});

test("файла не было: update получает null, файл создан (в том числе во вложенной папке)", async (t) => {
  const repo = await makeRepo(t);
  let seen: string | null | undefined = "не вызван";
  const r = await commitFileOnMain({
    repo, main: "main", file: "docs/NEW.md", message: "add",
    update: (cur) => { seen = cur; return "привет\n"; },
  });
  assert.equal(seen, null);
  assert.equal(r.changed, true);
  assert.equal(fs.readFileSync(path.join(repo, "docs", "NEW.md"), "utf8"), "привет\n");
});

test("незакоммиченная правка того же файла в папке проекта: ошибка, main не сдвинут, .release убрана", async (t) => {
  const repo = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), "правка владельца\n");
  const old = await sha(repo, "main");
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "релиз\n" }),
    // хвост ошибки git («commit your changes or stash them» или имя файла) зависит от версии git — его не сверяем
    (e: Error) => /не удалось продвинуть main \(ff\)/.test(e.message),
  );
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.readFileSync(path.join(repo, "CHANGELOG.md"), "utf8"), "правка владельца\n");
  assert.equal(fs.existsSync(releaseDir(repo)), false);
  assert.doesNotMatch(await worktrees(repo), /\.release/);
});

test("остатки прошлой .release (зарегистрированная копия с мусором) убираются перед работой", async (t) => {
  const repo = await makeRepo(t);
  const dir = releaseDir(repo);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await gitOk(repo, ["worktree", "add", "--detach", dir, "main"]);
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "мусор\n");
  fs.writeFileSync(path.join(dir, "junk.txt"), "junk\n");
  const r = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "чисто\n" });
  assert.equal(r.changed, true);
  assert.equal((await gitOk(repo, ["show", "--name-only", "--format=", "main"])).stdout.trim(), "CHANGELOG.md");
  assert.equal((await gitOk(repo, ["show", "main:CHANGELOG.md"])).stdout, "чисто\n");
  assert.equal(fs.existsSync(dir), false);
});

test("остатки .release — просто папка без записи git — тоже убираются", async (t) => {
  const repo = await makeRepo(t);
  const dir = releaseDir(repo);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "junk.txt"), "junk\n");
  const r = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "x\n" });
  assert.equal(r.changed, true);
  assert.equal(fs.existsSync(dir), false);
});

test("нет основной ветки — ошибка, update не вызван", async (t) => {
  const repo = await makeRepo(t);
  let called = false;
  await assert.rejects(
    commitFileOnMain({ repo, main: "nope", file: "CHANGELOG.md", message: "m", update: () => { called = true; return "x"; } }),
    /нет основной ветки nope/,
  );
  assert.equal(called, false);
});

test("путь файла вне репозитория — ошибка, main не сдвинут", async (t) => {
  const repo = await makeRepo(t);
  const old = await sha(repo, "main");
  for (const file of ["../out.md", "/tmp/abs.md", "docs/../../x.md", "", ".", "..", "docs/.."]) {
    await assert.rejects(
      commitFileOnMain({ repo, main: "main", file, message: "m", update: () => "x" }),
      /недопустимый путь файла/,
      file,
    );
  }
  assert.equal(await sha(repo, "main"), old);
});

/** fs.rmSync бросает на уборке .release в finally (второй вызов по папке копии; первый — уборка остатков до работы). */
function failFinalCleanup(t: { mock: { method: typeof import("node:test").mock.method } }, dir: string) {
  const real = fs.rmSync.bind(fs);
  let calls = 0;
  t.mock.method(fs, "rmSync", (p: fs.PathLike, o?: fs.RmOptions) => {
    if (String(p) === dir && ++calls === 2) throw new Error("EBUSY: папка занята");
    return real(p, o);
  });
  return t.mock.method(console, "warn", () => {});
}

test("уборка .release бросает после сдвига main: коммит всё равно возвращается, main сдвинут, сбой в журнале", async (t) => {
  const repo = await makeRepo(t);
  const old = await sha(repo, "main");
  const warn = failFinalCleanup(t, releaseDir(repo));
  const r = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release v0.3.0", update: () => "релиз\n" });
  assert.equal(r.changed, true);
  assert.equal(await sha(repo, "main"), r.sha);
  assert.equal(await sha(repo, "main^"), old);
  assert.equal((await gitOk(repo, ["show", "main:CHANGELOG.md"])).stdout, "релиз\n");
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /не удалось убрать .*\.release: EBUSY/);
});

test("уборка .release бросает после отказа сдвига: наружу исходная ошибка, а не ошибка уборки", async (t) => {
  const repo = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), "правка владельца\n");
  const old = await sha(repo, "main");
  const warn = failFinalCleanup(t, releaseDir(repo));
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "релиз\n" }),
    /не удалось продвинуть main \(ff\)/,
  );
  assert.equal(await sha(repo, "main"), old);
  assert.equal(warn.mock.callCount(), 1);
});

/** Шпион запуска git: пишет каждый вызов и его предел, затем зовёт настоящий git (или подмену fake). */
function spyGit(fake?: (args: string[]) => ExecResult | null, realOpts?: (o: RunOpts | undefined) => RunOpts | undefined) {
  const calls: { op: string; timeoutMs: number | undefined }[] = [];
  const run = async (cwd: string, args: string[], opts?: RunOpts): Promise<ExecResult> => {
    calls.push({ op: args.slice(0, 2).join(" "), timeoutMs: opts?.timeoutMs });
    return fake?.(args) ?? git(cwd, args, realOpts ? realOpts(opts) : opts);
  };
  return { calls, run };
}

test("каждый вызов git коммита релиза — с пределом RELEASE_GIT_TIMEOUT_MS, включая worktree add, commit и сдвиг main", async (t) => {
  for (const onMain of [true, false]) {
    const repo = await makeRepo(t);
    if (!onMain) await gitOk(repo, ["checkout", "-q", "-b", "side"]);
    const spy = spyGit();
    const r = await commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "x\n", git: spy.run });
    assert.equal(r.changed, true);
    assert.equal(await sha(repo, "main"), r.sha);
    const ops = spy.calls.map((c) => c.op);
    for (const op of ["rev-parse -q", "ls-tree -z", "show " + (await sha(repo, "main^")) + ":CHANGELOG.md", "worktree add", "add --", "commit -q", "rev-parse HEAD", "worktree list", "worktree prune"]) {
      assert.ok(ops.includes(op), `нет вызова git ${op}: ${ops.join(", ")}`);
    }
    assert.ok(ops.includes(onMain ? "merge --ff-only" : "update-ref -m"), ops.join(", "));
    spy.calls.forEach((c) => assert.equal(c.timeoutMs, RELEASE_GIT_TIMEOUT_MS, `git ${c.op} без предела по времени`));
  }
});

test("зависший git commit гасится пределом: ошибка «превышен предел», main не сдвинут, .release убрана", async (t) => {
  const repo = await makeRepo(t);
  // хуки git сервиса не запускает (SPR-62-SERVER-GIT_HARDEN) — зависание commit изображает sleep с тем же пределом
  const old = await sha(repo, "main");
  // предел релиза запрошен, но сокращён, чтобы тест не ждал минуту
  const short = (o: RunOpts | undefined) => (o?.timeoutMs === RELEASE_GIT_TIMEOUT_MS ? { ...o, timeoutMs: 500 } : o);
  const hang = async (cwd: string, args: string[], opts?: RunOpts): Promise<ExecResult> =>
    args[0] === "commit" ? run("sleep", ["30"], cwd, short(opts)) : git(cwd, args, short(opts));
  const started = Date.now();
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "x\n", git: hang }),
    /release-commit: git commit — превышен предел 60 с/,
  );
  assert.ok(Date.now() - started < 20_000, "commit ждали дольше предела");
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
  assert.doesNotMatch(await worktrees(repo), /\.release/);
});

test("git worktree add завершился с ошибкой: «не удалось создать .release», update-ref и commit не звались, main на месте", async (t) => {
  const repo = await makeRepo(t);
  const old = await sha(repo, "main");
  const spy = spyGit((args) => (args[0] === "worktree" && args[1] === "add" ? { code: 128, stdout: "", stderr: "fatal: диск полон" } : null));
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "Release", update: () => "x\n", git: spy.run }),
    /не удалось создать .*\.release: fatal: диск полон/,
  );
  const ops = spy.calls.map((c) => c.op);
  assert.ok(!ops.includes("commit -q") && !ops.includes("merge --ff-only") && !ops.includes("update-ref -m"), ops.join(", "));
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
});

test("основная ветка не выгружена и сдвинута во время работы: update-ref со сверкой отказывает, main не перезаписан", async (t) => {
  const repo = await makeRepo(t);
  await gitOk(repo, ["checkout", "-q", "-b", "side"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "side\n");
  await gitOk(repo, ["commit", "-q", "-am", "side"]);
  const moved = await sha(repo, "side");
  await assert.rejects(
    commitFileOnMain({
      repo, main: "main", file: "CHANGELOG.md", message: "Release",
      update: async () => { await gitOk(repo, ["branch", "-f", "main", "side"]); return "x\n"; },
    }),
    /не удалось продвинуть main \(ref\)/,
  );
  assert.equal(await sha(repo, "main"), moved);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
});

test("update бросает — .release не создаётся, main на месте", async (t) => {
  const repo = await makeRepo(t);
  const old = await sha(repo, "main");
  await assert.rejects(
    commitFileOnMain({ repo, main: "main", file: "CHANGELOG.md", message: "m", update: () => { throw new Error("сбой"); } }),
    /сбой/,
  );
  assert.equal(await sha(repo, "main"), old);
  assert.equal(fs.existsSync(releaseDir(repo)), false);
  assert.equal((await git(repo, ["status", "--porcelain"])).stdout, "");
});
