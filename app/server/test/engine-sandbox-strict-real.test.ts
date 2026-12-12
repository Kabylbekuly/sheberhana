import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareClaudeHome } from "../src/engines/claude-login.ts";
import { probeSandbox, sandboxed } from "../src/engines/sandbox.ts";
import { SANDBOX_MARKER } from "../src/engines/sandbox.ts";
import { nestedTest } from "./nested.ts";

// Строгий профиль под настоящим Seatbelt (SPR-62; часть engine-sandbox-strict.test.ts). Пропуск — по той же пробе, что в engine-sandbox.test.ts.

const REAL_PROBE = await probeSandbox();
const REAL_SKIP = REAL_PROBE === "missing" ? "нет /usr/bin/sandbox-exec" : REAL_PROBE === "nested" ? "вложенная песочница недоступна (проверка уже в песочнице)" : false;

delete process.env[SANDBOX_MARKER];

function tmp(t: { after(fn: () => void): void }, base = os.tmpdir()): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, "sheber-strict-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@localhost",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@localhost",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
}

/** Репозиторий с рабочей копией задачи, как у сервиса: <root>/repo, <root>/repo-wt/T-1, файл задачи в .tasks. */
function repoSetup(root: string): { repo: string; wt: string; taskFile: string } {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "r\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "init");
  const wt = path.join(root, "repo-wt", "T-1");
  git(repo, "worktree", "add", "-q", "-b", "task/T-1", wt);
  const tasks = path.join(root, "repo-wt", ".tasks");
  fs.mkdirSync(path.join(tasks, "kb-out", "T-1"), { recursive: true });
  const taskFile = path.join(tasks, "T-1.md");
  fs.writeFileSync(taskFile, "# T-1\n");
  return { repo, wt, taskFile };
}

/** Годный файл долгого токена Claude в SHEBERHANA_HOME (строгий запуск claude без него отказывает). */
function writeToken(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "claude-oauth-token"), "sk-ant-oat01-test\n", { mode: 0o600 });
}

/** Команда под строгим профилем настоящего sandbox-exec; код выхода и stderr. */
function inStrict(o: { home: string; user: string; cwd: string; taskFile?: string }, bin: string, args: string[]): { status: number | null; stderr: string } {
  const cmd = sandboxed(bin, args, {
    home: o.home, userHome: o.user, env: { ...GIT_ENV, PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd: o.cwd, warn: () => {},
    strict: { cwd: o.cwd, ...(o.taskFile ? { taskFile: o.taskFile, taskId: "T-1" } : {}) },
  });
  assert.equal(cmd.sandboxed, true);
  const r = spawnSync(cmd.bin, cmd.args, { cwd: o.cwd, env: GIT_ENV, encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}
const TRY = "const fs=require('fs');const [op,p]=process.argv.slice(1);try{op==='r'?fs.readFileSync(p):fs.appendFileSync(p,'');process.exit(0)}catch(e){console.error(e.code);process.exit(e.code==='EPERM'?3:4)}";

// Корень — в домашней папке: временные папки строгий профиль открывает на запись, и запрет «вне списка» там не виден.
nestedTest("настоящий Seatbelt, strict: запись в рабочую копию, tmp, git commit — работает; основная копия, .git/config, hooks, вне списка — EPERM", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t, os.homedir());
  const { repo, wt, taskFile } = repoSetup(root);
  const o = { home: path.join(root, "qhome"), user: path.join(root, "user"), cwd: wt, taskFile };
  const node = (op: string, p: string) => inStrict(o, process.execPath, ["-e", TRY, op, p]).status;
  assert.equal(node("w", path.join(wt, "new.txt")), 0);
  assert.equal(node("w", path.join(fs.realpathSync(os.tmpdir()), `sheber-strict-${process.pid}`)), 0);
  fs.rmSync(path.join(fs.realpathSync(os.tmpdir()), `sheber-strict-${process.pid}`), { force: true });
  assert.equal(node("w", taskFile), 0);
  assert.equal(node("w", path.join(path.dirname(taskFile), "kb-out", "T-1", "page.md")), 0);
  assert.equal(inStrict(o, "git", ["add", "new.txt"]).status, 0);
  assert.equal(inStrict(o, "git", ["commit", "-q", "-m", "x"]).status, 0);
  assert.equal(node("w", path.join(repo, "README.md")), 3);
  assert.equal(node("w", path.join(repo, ".git", "config")), 3);
  assert.equal(node("w", path.join(repo, ".git", "hooks", "pre-commit")), 3);
  assert.equal(node("w", path.join(repo, ".git", "info", "exclude")), 3);
  assert.equal(node("w", path.join(repo, ".git", "config.worktree")), 3);
  assert.equal(node("w", path.join(wt, ".git")), 3, "файл .git рабочей копии");
  assert.notEqual(inStrict(o, "/bin/mv", [path.join(wt, ".git"), path.join(wt, ".git-old")]).status, 0, "файл .git не переносится");
  assert.ok(fs.existsSync(path.join(wt, ".git")) && !fs.existsSync(path.join(wt, ".git-old")));
  assert.equal(node("w", path.join(root, "outside.txt")), 3);
  assert.equal(node("w", path.join(path.dirname(taskFile), "OTHER-2.md")), 3);
  assert.equal(node("w", path.join(repo, ".git", "worktrees", "T-1", "commondir")), 3);
  // ~/.claude владельца закрыт целиком: ни сессии, ни настройки, ни снимки оболочки не пишутся
  fs.mkdirSync(path.join(o.user, ".claude", "projects"), { recursive: true });
  fs.mkdirSync(path.join(o.user, ".claude", "shell-snapshots"), { recursive: true });
  for (const f of [".claude/projects/s.jsonl", ".claude/shell-snapshots/s.sh", ".claude/settings.json", ".claude.json"]) assert.equal(node("w", path.join(o.user, f)), 3, f);
  assert.notEqual(inStrict(o, "/bin/mkdir", [path.join(o.user, ".claude", "commands")]).status, 0, "~/.claude/commands не создаётся");
  assert.ok(!fs.existsSync(path.join(o.user, ".claude", "commands")));
  assert.equal(inStrict(o, "/bin/mv", [path.join(o.user, ".claude"), path.join(o.user, ".claude-old")]).status !== 0, true, "~/.claude не переносится");
  assert.ok(!fs.existsSync(path.join(repo, ".git", "hooks", "pre-commit")) && !fs.existsSync(path.join(root, "outside.txt")));
});

nestedTest("настоящий Seatbelt, strict + claude-home: связка ключей и ~/.claude не читаются и не пишутся; своя папка проекта пишется, чужая — нет; токен не читается", { skip: REAL_SKIP }, async (t) => {
  const root = tmp(t, os.homedir());
  const home = path.join(root, "qhome");
  const user = path.join(root, "user");
  const cwd = path.join(root, "wt");
  const ch = path.join(home, "claude-home");
  fs.mkdirSync(cwd, { recursive: true });
  writeToken(home);
  const ownProject = await prepareClaudeHome(ch, cwd);
  const foreign = path.join(ch, "projects", "-Users-someone-other");
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, "s.jsonl"), "чужая сессия");
  for (const d of [path.join(user, "Library", "Keychains"), path.join(user, ".claude", "projects")]) fs.mkdirSync(d, { recursive: true });
  const ownerFiles = [path.join(user, "Library", "Keychains", "login.keychain-db"), path.join(user, ".claude", "projects", "m.jsonl"), path.join(user, ".claude.json")];
  for (const f of ownerFiles) fs.writeFileSync(f, "владелец");
  const cmd = (args: string[]) => {
    const c = sandboxed(process.execPath, args, {
      home, userHome: user, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd, warn: () => {}, strict: { cwd, claudeHome: ch },
    });
    assert.equal(c.sandboxed, true);
    return spawnSync(c.bin, c.args, { cwd, encoding: "utf8" }).status;
  };
  const node = (op: string, p: string) => cmd(["-e", TRY, op, p]);
  for (const f of ownerFiles) {
    assert.equal(node("r", f), 3, `чтение ${f}`);
    assert.equal(node("w", f), 3, `запись ${f}`);
  }
  assert.equal(node("w", path.join(ch, ".claude.json")), 0, "своё состояние пишется");
  assert.equal(node("w", path.join(ownProject, "s.jsonl")), 0, "своя папка проекта пишется");
  assert.equal(node("r", path.join(foreign, "s.jsonl")), 3, "чужая папка проекта не читается");
  assert.equal(node("w", path.join(foreign, "x.jsonl")), 3, "чужая папка проекта не пишется");
  assert.equal(node("r", path.join(home, "claude-oauth-token")), 3, "файл токена не читается");
});

nestedTest("настоящий Seatbelt, strict: ключи и база доски не читаются, соседний файл читается", { skip: REAL_SKIP }, (t) => {
  const root = tmp(t, os.homedir());
  const home = path.join(root, "qhome");
  const user = path.join(root, "user");
  const cwd = path.join(root, "wt");
  for (const d of [cwd, path.join(user, ".ssh"), path.join(user, ".config", "gh"), path.join(home, "backups")]) fs.mkdirSync(d, { recursive: true });
  const files = [path.join(user, ".ssh", "id_ed25519"), path.join(user, ".config", "gh", "hosts.yml"), path.join(user, ".netrc"), path.join(user, ".npmrc"), path.join(user, ".claude.json"), path.join(home, "sheberhana.db"), path.join(home, "sheberhana.db-wal"), path.join(home, "backups", "b.db"), path.join(home, "token")];
  for (const f of files) fs.writeFileSync(f, "секрет");
  fs.writeFileSync(path.join(home, "neighbour"), "ok");
  const o = { home, user, cwd };
  for (const f of files) assert.equal(inStrict(o, process.execPath, ["-e", TRY, "r", f]).status, 3, f);
  assert.equal(inStrict(o, process.execPath, ["-e", TRY, "r", path.join(home, "neighbour")]).status, 0);
});

nestedTest("настоящий Seatbelt, strict + аккаунт B: своё состояние пишется; состояние и токен A, токен B, default и accounts.json не читаются", { skip: REAL_SKIP }, async (t) => {
  const root = tmp(t, os.homedir());
  const home = path.join(root, "qhome");
  const user = path.join(root, "user");
  const cwd = path.join(root, "wt");
  fs.mkdirSync(cwd, { recursive: true });
  const dirOf = (id: string) => path.join(home, "accounts", "claude", id);
  const files = [path.join(dirOf("a"), "state", "s.json"), path.join(dirOf("a"), "claude-oauth-token"), path.join(dirOf("b"), "claude-oauth-token"), path.join(home, "claude-home", "s.json"), path.join(home, "claude-oauth-token"), path.join(home, "accounts.json")];
  for (const f of files) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "секрет");
  }
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify([{ engine: "claude", id: "a", label: "a", enabled: true }, { engine: "claude", id: "b", label: "b", enabled: true }]));
  const own = path.join(dirOf("b"), "state");
  const ownProject = await prepareClaudeHome(own, cwd);
  const cmd = (args: string[]) => {
    const c = sandboxed(process.execPath, args, {
      home, userHome: user, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cwd, warn: () => {},
      strict: { cwd, claudeHome: own }, account: { engine: "claude", account_id: "b" },
    });
    assert.equal(c.sandboxed, true);
    return spawnSync(c.bin, c.args, { cwd, encoding: "utf8" }).status;
  };
  const node = (op: string, p: string) => cmd(["-e", TRY, op, p]);
  assert.equal(node("w", path.join(own, ".claude.json")), 0, "своё состояние пишется");
  assert.equal(node("w", path.join(ownProject, "s.jsonl")), 0, "своя папка проекта пишется");
  for (const f of files) {
    assert.equal(node("r", f), 3, `чтение ${f}`);
    assert.equal(node("w", f), 3, `запись ${f}`);
  }
  assert.equal(node("w", path.join(dirOf("a"), "state", "new.json")), 3, "в состояние A не пишется");
});
