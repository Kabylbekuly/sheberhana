import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { createAntigravityAdapter } from "../src/engines/antigravity.ts";
import { claudeStrictRun, createClaudeAdapter } from "../src/engines/claude.ts";
import { prepareClaudeHome } from "../src/engines/claude-login.ts";
import { deniedPaths, probeSandbox, sandboxed, SANDBOX_MARKER, sandboxProfile, sbplString } from "../src/engines/sandbox.ts";
import { chatSandboxRules, claudeProjectDirName, pathForms } from "../src/engines/sandbox-chat.ts";
import {
  currentSandboxMode,
  gitDirs,
  setSandboxModeSource,
  SandboxModeError,
  STRICT_HOME_DENY,
  STRICT_SHEBERHANA_DENY,
  strictProfile,
  strictRules,
} from "../src/engines/sandbox-strict.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runCheck } from "../src/runner/check.ts";
import { nestedTest } from "./nested.ts";

// Строгий профиль песочницы (SPR-62): текст профиля, режим из настройки на каждый запуск, проводка в claude и проверку.
// Настоящий Seatbelt — внизу, пропуск по той же пробе, что в engine-sandbox.test.ts (вложенная песочница при sheber done).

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

/** Правила одного вида из текста профиля: фильтры строк `(<verb> <ops> …)`. */
function rulesOf(profile: string, head: string): string[] {
  return profile
    .split("\n")
    .filter((l) => l.startsWith(`(${head} `))
    .map((l) => l.slice(head.length + 2, -1));
}
const sub = (p: string) => `(subpath ${sbplString(p)})`;
const lit = (p: string) => `(literal ${sbplString(p)})`;

// ---------- legacy и чат не меняются ----------

// Текст прежнего профиля для несуществующих путей (realpath не добавляет форм) — побайтно как до SPR-62, кроме одного
// literal: файл долгого токена Claude (claude-oauth-token) в SECRET_FILES — закрыт агенту в любом режиме.
const TOKEN_LIT = ' (literal "/nonexistent-sheber/home/claude-oauth-token")';
const LEGACY_GOLDEN =
  "(version 1)\n(allow default)\n" +
  '(deny file-read* file-write* (literal "/nonexistent-sheber/home/anthropic-key") (literal "/nonexistent-sheber/home/token") ' +
  '(literal "/nonexistent-sheber/home/typesafe-key") (literal "/nonexistent-sheber/home/backup-key") (literal "/nonexistent-sheber/home/telegram-token") ' +
  `(literal "/nonexistent-sheber/home/vapid.json")${TOKEN_LIT} (literal "/nonexistent-sheber/home/accounts.json") (literal "/nonexistent-sheber/user/.codex/auth.json"))\n` +
  '(deny file-write-unlink (literal "/nonexistent-sheber/home") (literal "/nonexistent-sheber") (literal "/") (literal "/nonexistent-sheber/user/.codex") (literal "/nonexistent-sheber/user"))\n' +
  '(deny process-exec (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/osascript"))\n' +
  '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.lsd.modifydb"))\n';

const base = (cwd: string) => ({ home: "/nonexistent-sheber/home", userHome: "/nonexistent-sheber/user", env: { PATH: "/bin" }, cwd, sandboxExec: process.execPath, warn: () => {} });

test("legacy: профиль исполнителя без strict побайтно прежний (эталон до SPR-62)", (t) => {
  const cwd = tmp(t);
  const cmd = sandboxed("sh", ["-c", "true"], base(cwd));
  assert.equal(cmd.args[1], LEGACY_GOLDEN);
  assert.equal(sandboxProfile(deniedPaths("/nonexistent-sheber/home", "/nonexistent-sheber/user")), LEGACY_GOLDEN);
  // strict: undefined — то же самое
  assert.equal(sandboxed("sh", ["-c", "true"], { ...base(cwd), strict: undefined }).args[1], LEGACY_GOLDEN);
  // без literal файла токена — ровно прежний текст (папки над ним те же: /nonexistent-sheber/home уже в списке)
  assert.equal(LEGACY_GOLDEN.split(TOKEN_LIT).length, 2);
  assert.ok(!LEGACY_GOLDEN.replace(TOKEN_LIT, "").includes("claude"));
});

test("ход чата: профиль чата тот же и при strict (строгий профиль чату не применяется)", (t) => {
  const cwd = tmp(t);
  const chat = { projectDir: cwd, otherProjects: [], allow: ["/nonexistent-sheber/home/chats/1"] };
  const legacy = sandboxed("sh", [], { ...base(cwd), chat }).args[1];
  const withStrict = sandboxed("sh", [], { ...base(cwd), chat, strict: { cwd } }).args[1];
  assert.equal(withStrict, legacy);
  assert.equal(legacy, sandboxProfile(deniedPaths("/nonexistent-sheber/home", "/nonexistent-sheber/user"), chatSandboxRules("/nonexistent-sheber/home", "/nonexistent-sheber/user", chat)));
});

// ---------- текст строгого профиля ----------

test("strict: запись закрыта по умолчанию, открыта ровно по списку; .git/config и hooks закрыты, остальной .git открыт", (t) => {
  const root = tmp(t);
  const { repo, wt, taskFile } = repoSetup(root);
  const user = path.join(root, "user");
  const home = path.join(root, "qhome");
  const p = sandboxed("sh", [], { ...base(wt), home, userHome: user, strict: { cwd: wt, taskFile, taskId: "T-1" } }).args[1]!;
  assert.ok(p.startsWith("(version 1)\n(allow default)\n(deny file-write*)\n"), p);
  const lines = p.split("\n");
  const allowWrite = lines.find((l) => l.startsWith("(allow file-write* "))!;
  const common = path.join(repo, ".git");
  const gitDir = path.join(common, "worktrees", "T-1");
  // каждая разрешённая папка — subpath, каждый файл — literal
  // список мест записи — ровно ожидаемый (как задан и realpath), без лишних: ни ~/.config, ни /dev/disk0, ни ~/.claude.json
  // временные: /private/tmp и своя os.tmpdir(), но не весь /private/var/folders
  // ~/.claude и ~/.claude.json.lock больше не открыты: состояние claude — в своей папке claude-home
  const expectSub = [wt, common, gitDir, "/private/tmp", os.tmpdir(), path.join(user, ".npm"), path.join(user, ".cache"), path.join(user, "Library/Caches"), "/dev/fd"];
  const expectLit = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/dtracehelper", "/dev/stdout", "/dev/stderr"];
  const got = (kind: string) => new Set([...allowWrite.matchAll(/\((subpath|literal) "([^"]*)"\)/g)].filter((m) => m[1] === kind).map((m) => m[2]!));
  assert.deepEqual(got("subpath"), new Set(expectSub.flatMap((p) => pathForms(p))));
  assert.deepEqual(got("literal"), new Set(expectLit.flatMap((p) => pathForms(p))));
  for (const no of [user, home, repo, path.join(user, ".config"), path.join(user, ".claude"), path.join(user, ".claude.json"), path.join(user, ".claude.json.lock"), "/dev/disk0", "/dev", "/", "/private/var/folders", "/var/folders"]) {
    assert.ok(!allowWrite.includes(sub(no)) && !allowWrite.includes(lit(no)), no);
  }
  // .git/config и hooks закрыты на запись после разрешений (последнее правило побеждает)
  const noWrite = lines.findIndex((l) => l.startsWith("(deny file-write* "));
  assert.ok(noWrite > lines.indexOf(allowWrite));
  assert.ok(lines[noWrite]!.includes(lit(path.join(common, "config"))) && lines[noWrite]!.includes(sub(path.join(common, "hooks"))), lines[noWrite]);
  assert.ok(lines[noWrite]!.includes(lit(path.join(gitDir, "config.worktree"))));
  // info/ общей .git и файл .git в корне рабочей копии (SPR-62-ENGINES-STRICT_GIT_PATHS); config.worktree общей — тоже
  assert.ok(lines[noWrite]!.includes(sub(path.join(common, "info"))), lines[noWrite]);
  assert.ok(lines[noWrite]!.includes(lit(path.join(wt, ".git"))), lines[noWrite]);
  assert.ok(lines[noWrite]!.includes(lit(path.join(common, "config.worktree"))), lines[noWrite]);
  // коммиту нужны objects, refs, logs, packed-refs, worktrees/<имя>: они не закрыты отдельными правилами
  for (const ok of ["objects", "refs", "logs", "worktrees"]) assert.ok(!lines[noWrite]!.includes(path.join(common, ok) + '"'), ok);
  // gitdir и commondir рабочей копии закрыты: по ним следующий запуск выбирает папки git
  for (const f of ["gitdir", "commondir"]) assert.ok(lines[noWrite]!.includes(lit(path.join(gitDir, f))), f);
  // ~/.claude закрыт целиком (запрет чтения и записи), отдельных правил его настроек больше нет
  assert.ok(!lines[noWrite]!.includes(path.join(user, ".claude")), lines[noWrite]);
  // папки над закрытым не переносятся: общий .git, его worktrees и папка рабочей копии; ~/.claude — нет (он и так закрыт)
  const unlink = lines.find((l) => l.startsWith("(deny file-write-unlink "))!;
  for (const d of [common, gitDir, path.join(common, "worktrees")]) assert.ok(unlink.includes(lit(d)), d);
  assert.ok(!unlink.includes(lit(path.join(user, ".claude"))));
  assert.ok(lines.indexOf(unlink) > noWrite);
  // своё: выгрузка kb-out задачи и файл задачи открыты, а .tasks целиком — нет
  const own = lines.find((l) => l.startsWith("(allow file-read* file-write* "))!;
  assert.ok(own.includes(sub(path.join(path.dirname(taskFile), "kb-out", "T-1"))) && own.includes(lit(taskFile)), own);
  assert.ok(!allowWrite.includes(sub(path.dirname(taskFile))));
  assert.ok(noWrite > lines.indexOf(own), ".git закрыт после своих папок");
});

test("strict: чтение и запись закрыты для ключей, браузеров, других движков и базы доски (sheberhana.db*, backups, …)", (t) => {
  const root = tmp(t);
  const user = path.join(root, "user");
  const home = path.join(root, "qhome");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "sheberhana.db.pre-migrate"), "x");
  fs.writeFileSync(path.join(home, "server.log.1"), "x");
  const p = strictProfile(deniedPaths(home, user), strictRules(home, user, { cwd: root }));
  const deny = rulesOf(p, "deny file-read* file-write*");
  assert.equal(deny.length, 2, "ключи и база, затем секреты");
  for (const d of STRICT_HOME_DENY) assert.ok(deny[0]!.includes(sub(path.join(user, d))), d);
  // связка ключей входа и ~/.claude владельца — тоже закрыты целиком
  for (const d of [".ssh", ".config/gh", ".config/gcloud", ".gnupg", ".aws", ".docker", ".kube", ".gemini", ".codex", "Library/Cookies", "Library/Safari", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Keychains", ".claude"]) {
    assert.ok(deny[0]!.includes(sub(path.join(user, d))), d);
  }
  // файлы ключей в домашней — ровно этот список literal (~/.claude.json владельца, его копия и блокировка тоже)
  const homeLits = new Set([...deny[0]!.matchAll(/\(literal "([^"]*)"\)/g)].map((m) => m[1]!).filter((p) => p.startsWith(user + path.sep)));
  assert.deepEqual(homeLits, new Set([".netrc", ".npmrc", ".git-credentials", ".config/git/credentials", ".pypirc", ".claude.json", ".claude.json.backup", ".claude.json.lock"].map((f) => path.join(user, f))));
  // без claudeHome (проверка runCheck) правил папки состояния нет
  assert.ok(!p.includes("claude-home"), "проверке claude-home не открыт");
  for (const d of STRICT_SHEBERHANA_DENY) assert.ok(deny[0]!.includes(sub(path.join(home, d))), d);
  for (const f of ["sheberhana.db", "sheberhana.db-wal", "sheberhana.db-shm", "sheberhana.db-journal", "server.log", "sheberhana.db.pre-migrate", "server.log.1"]) {
    assert.ok(deny[0]!.includes(lit(path.join(home, f))), f);
  }
  // секреты — последним запретом файлов; перенос папок над ними закрыт; launchd закрыт
  for (const s of deniedPaths(home, user)) assert.ok(deny[1]!.includes(lit(s)), s);
  assert.ok(p.includes(`(deny file-write-unlink ${lit(home)}`));
  assert.ok(p.includes('(deny process-exec (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/osascript"))\n'));
  assert.ok(p.endsWith('(global-name "com.apple.lsd.modifydb"))\n'));
  // порядок: запрет ключей после разрешения записи, секреты — после всего открытого
  const lines = p.split("\n");
  const idx = (pre: string) => lines.findIndex((l) => l.startsWith(pre));
  assert.ok(idx("(allow file-write* ") < idx("(deny file-read* file-write* "));
  const last = lines.map((l, i) => (l.startsWith("(deny file-read* file-write* ") ? i : -1)).reduce((a, b) => Math.max(a, b));
  assert.ok(last > idx("(deny file-write* "));
});

test("strict: свои папки запуска (план lead, kbDir) открыты обратно, но не если в них лежит закрытое", (t) => {
  const root = tmp(t);
  const home = path.join(root, "qhome");
  const user = path.join(root, "user");
  const plan = path.join(home, "plans", "7");
  const kb = path.join(home, "plans", "7-kb");
  const r = strictRules(home, user, { cwd: root, outDir: plan, kbDir: kb });
  assert.deepEqual(r.own, [plan]);
  assert.deepEqual(r.ownRead, [kb]);
  const p = strictProfile([], r);
  assert.ok(p.indexOf(`(allow file-read* file-write* ${sub(plan)})`) > p.indexOf(sub(path.join(home, "plans"))));
  assert.ok(p.includes(`(allow file-read* ${sub(kb)})`));
  // папка плана = SHEBERHANA_HOME или её предок, kbDir = папка plans — не открываются
  for (const bad of [home, root, path.join(home, "plans")]) {
    const rr = strictRules(home, user, { cwd: root, outDir: bad, kbDir: bad });
    assert.deepEqual([rr.own, rr.ownRead], [[], []], bad);
  }
});

test("strict: claude-home открыт после запретов базы, его projects закрыт, своя папка проекта открыта; секреты — последними", (t) => {
  const root = tmp(t);
  const home = path.join(root, "qhome");
  const user = path.join(root, "user");
  const cwd = path.join(root, "wt");
  fs.mkdirSync(cwd);
  const ch = path.join(home, "claude-home");
  const r = strictRules(home, user, { cwd, claudeHome: ch });
  const projects = path.join(ch, "projects");
  const own = path.join(projects, claudeProjectDirName(cwd));
  assert.deepEqual([r.claudeHome, r.claudeProjects, r.claudeOwnProject], [[ch], [projects], [own]]);
  const secrets = deniedPaths(home, user);
  const p = strictProfile(secrets, r);
  const lines = p.split("\n");
  const at = (line: string) => {
    const i = lines.indexOf(line);
    assert.ok(i >= 0, `${line}\n---\n${p}`);
    return i;
  };
  const openHome = at(`(allow file-read* file-write* ${sub(ch)})`);
  const closeProjects = at(`(deny file-read* file-write* ${sub(projects)})`);
  const meta = at(`(allow file-read-metadata ${lit(projects)})`);
  const openOwn = at(`(allow file-read* file-write* ${sub(own)})`);
  const dbDeny = lines.findIndex((l) => l.startsWith("(deny file-read* file-write* ") && l.includes(lit(path.join(home, "sheberhana.db"))));
  const secretDeny = lines.findIndex((l) => l.startsWith("(deny file-read* file-write* ") && l.includes(lit(path.join(home, "claude-oauth-token"))));
  assert.ok(dbDeny >= 0 && secretDeny >= 0);
  assert.ok(dbDeny < openHome && openHome < closeProjects && closeProjects < meta && meta < openOwn && openOwn < secretDeny, p);
  // настройки и расширения Claude Code в claude-home: запись закрыта после открытия папки, чтение остаётся
  const dirs = ["hooks", "commands", "agents", "skills", "plugins"].map((n) => path.join(ch, n));
  const files = ["settings.json", "settings.local.json"].map((n) => path.join(ch, n));
  assert.deepEqual([r.claudeNoWrite, r.claudeNoWriteLit], [dirs, files]);
  const denyLine = `(deny file-write* ${[...dirs.map(sub), ...files.map(lit)].join(" ")})`;
  assert.ok(at(denyLine) > openOwn && at(denyLine) < secretDeny, p);
  assert.ok(!p.includes(`(deny file-read* file-write* ${sub(dirs[0]!)}`), "чтение не закрыто");
  // ~/.claude владельца не открывается и с claude-home
  assert.ok(!r.claudeHome.some((x) => x.startsWith(path.join(user, ".claude"))));
  // claude-home, равный SHEBERHANA_HOME или выше, — не открывается (и его projects-правил нет)
  for (const bad of [home, root]) {
    const rr = strictRules(home, user, { cwd, claudeHome: bad });
    assert.deepEqual([rr.claudeHome, rr.claudeProjects, rr.claudeOwnProject, rr.claudeNoWrite, rr.claudeNoWriteLit], [[], [], [], [], []], bad);
  }
});

test("проверка runCheck в strict: claude-home не открыт", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const dir = path.join(root, "wt");
  fs.mkdirSync(dir);
  const r = await runCheck(dir, "true", { home, sandboxExec: sbx.exec, sandboxInside: false, allowUnsandboxed: false, sandboxMode: "strict" });
  assert.equal(r.ok, true, r.output);
  assert.ok(sbx.argv()[1]!.includes("(deny file-write*)\n"));
  assert.ok(!sbx.argv()[1]!.includes("claude-home"));
});

test("strict: путь с кавычкой экранирован через sbplString, с управляющим символом — отказ", (t) => {
  const root = tmp(t);
  const cwd = path.join(root, 'w"q\\');
  fs.mkdirSync(cwd);
  const p = strictProfile([], strictRules(path.join(root, "h"), path.join(root, "u"), { cwd }));
  assert.ok(p.includes(sub(cwd)) && p.includes('w\\"q\\\\"'), p);
  assert.throws(() => strictProfile([], strictRules(path.join(root, "h"), path.join(root, "u"), { cwd: path.join(root, "a\nb") })), /управляющим символом/);
});

test("gitDirs: основная копия, рабочая копия по обратной ссылке; подмена gitdir и .git выше cwd — null", (t) => {
  const root = tmp(t);
  const { repo, wt } = repoSetup(root);
  assert.deepEqual(gitDirs(repo), { gitDir: path.join(repo, ".git"), common: path.join(repo, ".git") });
  assert.deepEqual(gitDirs(wt), { gitDir: path.join(repo, ".git", "worktrees", "T-1"), common: path.join(repo, ".git") });
  // подпапка рабочей копии — .git не ищется выше
  fs.mkdirSync(path.join(wt, "sub"));
  assert.equal(gitDirs(path.join(wt, "sub")), null);
  assert.equal(gitDirs(path.join(root, "нет")), null);
  // агент переписал .git рабочей копии на чужую папку: у неё нет обратной ссылки — запись в git не открывается
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${other}\n`);
  assert.equal(gitDirs(wt), null);
  // обратная ссылка есть, но commondir ведёт не в репозиторий
  fs.writeFileSync(path.join(other, "gitdir"), path.join(wt, ".git"));
  fs.writeFileSync(path.join(other, "commondir"), root);
  assert.equal(gitDirs(wt), null);
  // без git профиль строится: запись только в рабочую папку и по списку, правил .git нет
  const r = strictRules(path.join(root, "h"), path.join(root, "u"), { cwd: wt });
  assert.ok([...r.noWrite, ...r.noWriteLit, ...r.noMove].every((p) => !p.includes(".git") && !p.startsWith(other)), JSON.stringify(r));
  assert.ok(!r.write.includes(other) && !r.write.includes(root));
});

test("gitDirs: commondir рабочей копии переписан на чужой настоящий репозиторий — null (папка не в его worktrees)", (t) => {
  const root = tmp(t);
  const { repo, wt } = repoSetup(root);
  const foreign = path.join(root, "foreign");
  fs.mkdirSync(foreign);
  git(foreign, "init", "-q", "-b", "main");
  const gitDir = path.join(repo, ".git", "worktrees", "T-1");
  // прежний запуск (до запрета записи commondir) переписал его: обратная ссылка gitdir сходится, HEAD и objects есть
  fs.writeFileSync(path.join(gitDir, "commondir"), path.join(foreign, ".git"));
  assert.equal(gitDirs(wt), null);
  const r = strictRules(path.join(root, "h"), path.join(root, "u"), { cwd: wt });
  assert.ok(!r.write.some((p) => p.startsWith(foreign)), "чужой .git не открыт на запись");
  // относительный commondir на свой репозиторий (как пишет git) — принимается
  fs.writeFileSync(path.join(gitDir, "commondir"), "../..\n");
  assert.deepEqual(gitDirs(wt), { gitDir, common: path.join(repo, ".git") });
});

// ---------- режим ----------

test("currentSandboxMode: без источника legacy; источник читается при каждом вызове; сбой и неверное значение — отказ с записью в журнал", (t) => {
  assert.equal(currentSandboxMode(), "legacy");
  let mode: "legacy" | "strict" = "strict";
  const off = setSandboxModeSource(() => mode);
  t.after(off);
  assert.equal(currentSandboxMode(), "strict");
  mode = "legacy";
  assert.equal(currentSandboxMode(), "legacy");
  const off2 = setSandboxModeSource(() => {
    throw new Error("база закрыта");
  });
  t.after(off2);
  const log: string[] = [];
  assert.throws(() => currentSandboxMode((m) => log.push(m)), (e: unknown) => e instanceof SandboxModeError && /не прочитан — база закрыта/.test(e.message));
  assert.equal(log.length, 1);
  assert.match(log[0]!, /отказ запуска: режим песочницы \(sandbox_mode\) не прочитан — база закрыта/);
  // по умолчанию — в console.error
  const errs: string[] = [];
  t.mock.method(console, "error", (m: string) => errs.push(m));
  assert.throws(() => currentSandboxMode(), SandboxModeError);
  assert.equal(errs.length, 1);
  // снятие источника возвращает предыдущий (а не умолчание)
  mode = "strict";
  off2();
  assert.equal(currentSandboxMode(), "strict");
  off2();
  assert.equal(currentSandboxMode(), "strict", "повторное снятие ничего не трогает");
  // неверное значение от источника — тоже отказ
  const off3 = setSandboxModeSource(() => "STRICT" as "strict");
  t.after(off3);
  assert.throws(() => currentSandboxMode(() => {}), /неверный режим песочницы "STRICT"/);
  off3();
  // снятие не последнего источника: действует последний
  const off4 = setSandboxModeSource(() => "strict");
  t.after(off4);
  mode = "legacy";
  off();
  assert.equal(currentSandboxMode(), "strict");
  off4();
  assert.equal(currentSandboxMode(), "legacy", "стек пуст — умолчание");
});

test("claude: режим не прочитан — отказ запуска (end с ошибкой), claude не запускается", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const job = jobIn(root);
  const a = createClaudeAdapter({
    bin: "/usr/bin/true", env: { ...process.env, SHEBERHANA_HOME: path.join(root, "qhome") }, sandboxExec: sbx.exec,
    sandboxMode: () => {
      throw new SandboxModeError("[sheberhana] отказ запуска: режим песочницы (sandbox_mode) не прочитан — база закрыта");
    },
  });
  const evs = await drain(a, job);
  const end = evs.find((e) => e.type === "end");
  assert.ok(end && end.type === "end" && end.exit_code === 1 && /sandbox_mode/.test(end.error ?? ""), JSON.stringify(evs));
  assert.ok(!fs.existsSync(path.join(root, "argv")), "sandbox-exec не вызывался");
});

test("claudeStrictRun: strict — данные задания; legacy и ход чата — undefined", () => {
  const ok = () => Promise.resolve({ ok: true, message: "" });
  const job: EngineJob = {
    role: "lead", agent: "a", taskId: "T-1", taskFile: "/t/.tasks/T-1.md", cwd: "/w", outDir: "/q/plans/1", kbDir: "/q/kb", prompt: "",
    maxTurns: 1, mainBranch: "main", allowedCommands: [], session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok }, signal: new AbortController().signal,
  };
  assert.deepEqual(claudeStrictRun(job, "strict"), { cwd: "/w", taskFile: "/t/.tasks/T-1.md", taskId: "T-1", outDir: "/q/plans/1", kbDir: "/q/kb" });
  assert.equal(claudeStrictRun(job, "legacy"), undefined);
  assert.equal(claudeStrictRun({ ...job, chatIsolation: { projectDir: "/w", otherProjects: [], allow: [] } }, "strict"), undefined);
});

// ---------- проводка: claude, claude-api, antigravity, проверка ----------

/** Поддельный sandbox-exec: argv через NUL в файл рядом (кроме пробы probeSandbox), затем команда после `-p <профиль>`. */
function fakeSandbox(root: string): { exec: string; argv(): string[] } {
  const exec = path.join(root, "fake-sandbox-exec");
  const out = path.join(root, "argv");
  fs.writeFileSync(exec, `#!/bin/sh\n[ "$2" = "(version 1)(allow default)" ] || printf '%s\\0' "$@" > ${JSON.stringify(out)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  return { exec, argv: () => fs.readFileSync(out, "utf8").split("\0").slice(0, -1) };
}

/** Годный файл долгого токена Claude в SHEBERHANA_HOME (строгий запуск claude без него отказывает). */
function writeToken(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "claude-oauth-token"), "sk-ant-oat01-test\n", { mode: 0o600 });
}

async function drain(a: EngineAdapter, job: EngineJob): Promise<EngineEvent[]> {
  const evs: EngineEvent[] = [];
  for await (const e of a.run(job)) evs.push(e);
  return evs;
}

function jobIn(root: string): EngineJob {
  const wt = path.join(root, "wt");
  fs.mkdirSync(wt, { recursive: true });
  const tasks = path.join(root, ".tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const ok = () => Promise.resolve({ ok: true, message: "" });
  const taskFile = path.join(tasks, "T-1.md");
  fs.writeFileSync(taskFile, "# T\n");
  return {
    role: "worker", agent: "w1", taskId: "T-1", taskFile, cwd: wt, prompt: "p", maxTurns: 1, mainBranch: "main", allowedCommands: [],
    session: { note: ok, hold: ok, done: ok, approve: ok, reject: ok }, signal: new AbortController().signal,
  };
}

test("claude: режим берётся при каждом запуске — strict даёт строгий профиль, обратно legacy — прежний, без нового адаптера", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const job = jobIn(root);
  const env = { ...process.env, SHEBERHANA_HOME: home };
  writeToken(home);
  let mode: "legacy" | "strict" = "strict";
  const a = createClaudeAdapter({ bin: "/usr/bin/true", env, sandboxExec: sbx.exec, sandboxMode: () => mode });
  await drain(a, job);
  const strict = strictProfile(deniedPaths(home), strictRules(home, os.homedir(), claudeStrictRun(job, "strict", path.join(home, "claude-home"))!));
  assert.equal(sbx.argv()[1], strict);
  mode = "legacy";
  await drain(a, job);
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home)));
  // ход чата в strict — профиль чата, как прежде
  mode = "strict";
  const chat = { projectDir: job.cwd, otherProjects: [], allow: [] };
  await drain(a, { ...job, readOnly: true, noShell: true, chatIsolation: chat });
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home), chatSandboxRules(home, os.homedir(), chat)));
});

test("claude по умолчанию и antigravity: настройка через источник режима; antigravity остаётся на прежнем профиле", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const job = jobIn(root);
  const env = { ...process.env, SHEBERHANA_HOME: home };
  writeToken(home);
  t.after(setSandboxModeSource(() => "strict"));
  await drain(createClaudeAdapter({ bin: "/usr/bin/true", env, sandboxExec: sbx.exec }), job);
  assert.ok(sbx.argv()[1]!.includes("(deny file-write*)\n"), "claude — строгий");
  await drain(createAntigravityAdapter({ bin: "/usr/bin/true", env, sandboxExec: sbx.exec }), job);
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home)), "antigravity — прежний");
});

test("проверка runCheck: strict — строгий профиль на рабочую папку, legacy — прежний; режим на каждую проверку", async (t) => {
  const root = tmp(t);
  const sbx = fakeSandbox(root);
  const home = path.join(root, "qhome");
  const dir = path.join(root, "wt");
  fs.mkdirSync(dir);
  let mode: "legacy" | "strict" = "strict";
  t.after(setSandboxModeSource(() => mode));
  const opts = { home, sandboxExec: sbx.exec, sandboxInside: false, allowUnsandboxed: false };
  const r1 = await runCheck(dir, "true", opts);
  assert.equal(r1.ok, true, r1.output);
  assert.equal(sbx.argv()[1], strictProfile(deniedPaths(home), strictRules(home, os.homedir(), { cwd: dir })));
  mode = "legacy";
  const r2 = await runCheck(dir, "true", opts);
  assert.equal(r2.ok, true, r2.output);
  assert.equal(sbx.argv()[1], sandboxProfile(deniedPaths(home)));
  // явный режим в опциях сильнее настройки
  await runCheck(dir, "true", { ...opts, sandboxMode: "strict" });
  assert.ok(sbx.argv()[1]!.includes("(deny file-write*)\n"));
});

// ---------- настоящий sandbox-exec ----------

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

test("strictRules: accounts закрыт целиком, состояние своего аккаунта открыто обратно, accounts и его предки — нет", (t) => {
  const root = tmp(t);
  const home = path.join(root, "qhome");
  const own = path.join(home, "accounts", "claude", "b", "state");
  const r = strictRules(home, path.join(root, "user"), { cwd: path.join(root, "wt"), claudeHome: own });
  assert.ok(r.denyRead.includes(path.join(home, "accounts")));
  assert.deepEqual(r.claudeHome, [own]);
  assert.deepEqual(r.claudeProjects, [path.join(own, "projects")]);
  for (const bad of [path.join(home, "accounts"), path.join(home, "accounts", "claude")]) {
    assert.deepEqual(strictRules(home, path.join(root, "user"), { cwd: path.join(root, "wt"), claudeHome: bad }).claudeHome, [], bad);
  }
});

test("strictRules: claude-home аккаунта по умолчанию закрыт для аккаунта B, открыт своему запуску, проверке не упоминается", (t) => {
  const root = tmp(t);
  const home = path.join(root, "qhome");
  const user = path.join(root, "user");
  const cwd = path.join(root, "wt");
  const def = path.join(home, "claude-home");
  const b = strictRules(home, user, { cwd, claudeHome: path.join(home, "accounts", "claude", "b", "state") });
  assert.ok(b.denyRead.includes(def), "аккаунт B");
  assert.ok(b.denyRead.indexOf(def) >= 0 && !b.claudeHome.includes(def), "аккаунт B: открыта только своя папка");
  assert.ok(!strictRules(home, user, { cwd }).denyRead.includes(def), "проверка без claudeHome — как прежде");
  const own = strictRules(home, user, { cwd, claudeHome: def });
  assert.ok(!own.denyRead.includes(def), "свой запуск");
  assert.deepEqual(own.claudeHome, [def]);
});
