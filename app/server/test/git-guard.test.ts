import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { git, gitOk, setGitPreflight } from "../src/git/exec.ts";
import { createGitGuard, dangerousConfig, guardKey, isDangerousKey, maskKey, maskValue, parseScopedConfig, resetGitTrust } from "../src/git/guard.ts";
import { mergeTaskBranch } from "../src/git/merge.ts";
import { branchExists, ensureTaskWorktree, headSha, worktreeBase } from "../src/git/worktree.ts";

// Сторож настройки репозитория (SPR-62-SERVER-GIT_HARDEN): новый опасный ключ local/worktree останавливает создание
// копии, слияние, fetch и push; доверенный набор запоминается при первой проверке и подтверждается accept.

type T = { after: (fn: () => void) => void };
const ok = async () => ({ ok: true, output: "" });

async function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-gg-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo, check: "true" }), "2026-12-03 10:00").id;
  const guard = createGitGuard(db);
  t.after(setGitPreflight(guard.check));
  const task = async (id: string, file: string) => {
    const r = await ensureTaskWorktree(repo, id);
    fs.writeFileSync(path.join(r.path, file), file + "\n");
    await gitOk(r.path, ["add", "."]);
    await gitOk(r.path, ["commit", "-q", "-m", "work " + id]);
  };
  return { root, repo, db, pid, guard, task };
}

test("опасные ключи: список из задачи; безопасные (user, core.hooksPath, extensions) — нет", () => {
  for (const k of [
    "core.sshcommand", "core.pager", "core.editor", "core.askpass", "core.gitproxy", "credential.helper",
    "credential.https://x.example.helper", "filter.x.smudge", "diff.x.textconv", "diff.x.command", "diff.external",
    "merge.x.driver", "include.path", "includeif.gitdir:/x/.path", "alias.st", "gpg.program", "uploadpack.packobjectshook",
    "receivepack.x", "remote.origin.url", "remote.origin.pushurl", "remote.origin.uploadpack", "remote.origin.receivepack",
    "url.https://evil/.insteadof",
  ]) assert.ok(isDangerousKey(k), k);
  for (const k of ["user.name", "core.hookspath", "core.bare", "remote.origin.fetch", "diff.renames", "merge.ff", "branch.main.remote"]) {
    assert.ok(!isDangerousKey(k), k);
  }
  assert.equal(maskValue("credential.helper", "!f() { echo password=s3cret; }; f"), "***");
  assert.equal(maskValue("remote.origin.url", "https://me:s3cret@example.com/r.git"), "https://***@example.com/r.git");
  // токен без двоеточия в адресе
  assert.equal(maskValue("remote.origin.url", "https://abc0QQ0zz@example.com/r.git"), "https://***@example.com/r.git");
  assert.equal(maskValue("remote.origin.url", "git@github.com:me/r.git"), "git@github.com:me/r.git");
  assert.equal(maskValue("remote.origin.url", "ssh://git@github.com/me/r.git"), "ssh://***@github.com/me/r.git");
  // секрет по имени ключа и по значению (alias, sshCommand)
  assert.equal(maskValue("gpg.x.passphrase", "abc"), "***");
  assert.equal(maskValue("remote.origin.uploadpack", "my-secret-thing"), "***");
  assert.equal(maskValue("alias.up", "!f() { echo password=s3cret; }; f"), "***");
  assert.equal(maskValue("core.sshcommand", "ssh -o SetEnv=TOKEN=abc"), "***");
  assert.equal(maskValue("alias.st", "!touch /tmp/pwned"), "!touch /tmp/pwned");
  assert.equal(maskKey("credential.https://me:pw@host.helper"), "credential.https://***@host.helper");
  assert.equal(maskKey("url.https://tok@host/.insteadof"), "url.https://***@host/.insteadof");
  assert.equal(maskKey("alias.st"), "alias.st");
  assert.deepEqual(parseScopedConfig("local\0core.bare\nfalse\0local\0x.flag\0"), [
    { scope: "local", key: "core.bare", value: "false" },
    { scope: "local", key: "x.flag", value: "" },
  ]);
});

test("первая проверка запоминает набор владельца (husky core.hooksPath, filter.lfs, origin) — слияние идёт; новый filter → отказ, accept → проходит", async (t) => {
  const s = await setup(t);
  await gitOk(s.repo, ["config", "core.hooksPath", ".husky/_"]);
  await gitOk(s.repo, ["config", "filter.lfs.smudge", "git-lfs smudge -- %f"]);
  await gitOk(s.repo, ["config", "filter.lfs.process", "git-lfs filter-process"]);
  await gitOk(s.repo, ["config", "remote.origin.url", "https://me:s3cret@example.com/r.git"]);
  await s.task("T-1", "b.txt");
  const trusted = JSON.parse(getSetting(s.db, guardKey(s.pid)) ?? "null") as { entries: { key: string; value: string }[] };
  assert.deepEqual(trusted.entries.map((e) => e.key).sort(), ["filter.lfs.process", "filter.lfs.smudge", "remote.origin.url"]);
  assert.ok(!JSON.stringify(trusted).includes("s3cret"), "секрет в базе не хранится");
  assert.equal((await mergeTaskBranch({ repo: s.repo, id: "T-1", title: "x", verify: ok })).kind, "merged");

  await s.task("T-2", "c.txt");
  await gitOk(s.repo, ["config", "filter.x.smudge", "touch /tmp/pwned"]);
  const before = await headSha(s.repo);
  await assert.rejects(
    mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok }),
    (e: Error) => {
      assert.match(e.message, /^слияние остановлено: в настройке репозитория появилось filter\.x\.smudge = touch \/tmp\/pwned — его мог подложить агент/);
      assert.match(e.message, /git config --unset filter\.x\.smudge/);
      assert.match(e.message, new RegExp(`POST /api/projects/${s.pid}/git-guard/accept`));
      return true;
    },
  );
  assert.equal(await headSha(s.repo), before);
  assert.ok(await branchExists(s.repo, "task/T-2"));

  const v = await s.guard.view(s.pid, s.repo);
  assert.deepEqual(v.added.map((e) => e.key), ["filter.x.smudge"]);
  assert.deepEqual(v.removed, []);
  await s.guard.accept(s.pid, s.repo);
  assert.equal((await mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok })).kind, "merged");
});

test("alias и include.path → отказ создания копии с текстом сторожа; удалённый ключ отказа не даёт", async (t) => {
  const s = await setup(t);
  await s.task("T-1", "b.txt");
  await gitOk(s.repo, ["config", "alias.st", "!touch /tmp/pwned"]);
  await assert.rejects(ensureTaskWorktree(s.repo, "T-2"), /не удалось создать worktree .*T-2: в настройке репозитория появилось alias\.st = !touch \/tmp\/pwned/);
  await gitOk(s.repo, ["config", "--unset", "alias.st"]);
  fs.writeFileSync(path.join(s.root, "inc"), "[user]\n\tname = X\n");
  await gitOk(s.repo, ["config", "include.path", path.join(s.root, "inc")]);
  await assert.rejects(ensureTaskWorktree(s.repo, "T-2"), /появилось include\.path = /);
  await gitOk(s.repo, ["config", "--unset", "include.path"]);
  await s.task("T-2", "c.txt");
});

test("изменённое значение доверенного ключа и credential — отказ, секрет в тексте скрыт; push и fetch тоже под сторожем", async (t) => {
  const s = await setup(t);
  const bare = path.join(s.root, "remote.git");
  await gitOk(s.root, ["init", "-q", "--bare", "-b", "main", bare]);
  await gitOk(s.repo, ["remote", "add", "origin", bare]);
  // первый push — уже под сторожем: он и запоминает набор с origin
  await gitOk(s.repo, ["push", "-q", "origin", "main"]);
  assert.ok(getSetting(s.db, guardKey(s.pid)));
  await s.task("T-1", "b.txt");
  assert.equal((await mergeTaskBranch({ repo: s.repo, id: "T-1", title: "x", verify: ok, remote: "origin", mainBranch: "main" })).kind, "merged");
  assert.equal((await gitOk(bare, ["rev-parse", "main"])).stdout.trim(), await headSha(s.repo));

  await s.task("T-2", "c.txt");
  await gitOk(s.repo, ["config", "remote.origin.pushurl", "ext::sh -c touch% /tmp/pwned"]);
  const p = await git(s.repo, ["push", "-q", "origin", "main"]);
  assert.equal(p.code, 128);
  assert.match(p.stderr, /появилось remote\.origin\.pushurl = ext::sh/);
  const f = await git(s.repo, ["fetch", "-q", "origin"]);
  assert.equal(f.code, 128);
  await assert.rejects(mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok, remote: "origin" }), /remote\.origin\.pushurl/);
  await gitOk(s.repo, ["config", "--unset", "remote.origin.pushurl"]);

  await gitOk(s.repo, ["config", "remote.origin.url", path.join(s.root, "other.git")]);
  await assert.rejects(mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok, remote: "origin" }), /появилось remote\.origin\.url = /);
  await gitOk(s.repo, ["config", "remote.origin.url", bare]);

  await gitOk(s.repo, ["config", "credential.helper", "!f() { echo password=s3cret; }; f"]);
  await assert.rejects(mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok, remote: "origin" }), (e: Error) => {
    assert.match(e.message, /появилось credential\.helper = \*\*\*/);
    assert.doesNotMatch(e.message, /s3cret/);
    return true;
  });
  const v = await s.guard.view(s.pid, s.repo);
  assert.doesNotMatch(JSON.stringify(v), /s3cret/);
  await gitOk(s.repo, ["config", "--unset", "credential.helper"]);
  assert.equal((await mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok, remote: "origin" })).kind, "merged");
});

test("worktree-настройка копии слияния тоже сверяется; папка не проекта сервиса — без сторожа; порченый набор — отказ до accept", async (t) => {
  const s = await setup(t);
  await s.task("T-1", "b.txt");
  assert.equal((await mergeTaskBranch({ repo: s.repo, id: "T-1", title: "x", verify: ok })).kind, "merged");
  // копия .merge осталась; агент включил worktree-настройку и подложил в неё фильтр
  const mw = path.join(path.dirname(s.repo), "proj-wt", ".merge");
  assert.ok(fs.existsSync(mw));
  await gitOk(s.repo, ["config", "extensions.worktreeConfig", "true"]);
  await gitOk(mw, ["config", "--worktree", "filter.y.smudge", "touch /tmp/pwned"]);
  await s.task("T-2", "c.txt");
  await assert.rejects(mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok }), /filter\.y\.smudge/);
  await gitOk(mw, ["config", "--worktree", "--unset", "filter.y.smudge"]);
  assert.equal((await mergeTaskBranch({ repo: s.repo, id: "T-2", title: "x", verify: ok })).kind, "merged");

  // не проект сервиса: сторож молчит
  const other = path.join(s.root, "other");
  fs.mkdirSync(other);
  await gitOk(other, ["init", "-q"]);
  await gitOk(other, ["config", "alias.x", "!true"]);
  assert.equal(await s.guard.check(other, other), null);

  setSetting(s.db, guardKey(s.pid), "{не json");
  await gitOk(s.repo, ["config", "remote.origin.url", "https://example.com/r.git"]);
  assert.match((await s.guard.check(s.repo, s.repo)) ?? "", /remote\.origin\.url/);
  await s.guard.accept(s.pid, s.repo);
  assert.equal(await s.guard.check(s.repo, s.repo), null);
});

test("учётные данные в имени ключа и токен без двоеточия скрыты в отказе и GET; несколько ключей — «и ещё N»; removed виден", async (t) => {
  const s = await setup(t);
  await gitOk(s.repo, ["config", "alias.old", "!true"]);
  assert.equal(await s.guard.check(s.repo, s.repo), null);
  await gitOk(s.repo, ["config", "credential.https://me:pwKEY1@host.example.helper", "store"]);
  await gitOk(s.repo, ["config", "url.https://tokKEY2@host.example/.insteadof", "https://host.example/"]);
  await gitOk(s.repo, ["config", "remote.origin.url", "https://tokKEY3@host.example/r.git"]);
  await gitOk(s.repo, ["config", "--unset", "alias.old"]);
  const deny = (await s.guard.check(s.repo, s.repo)) ?? "";
  assert.match(deny, /^в настройке репозитория появилось credential\.https:\/\/\*\*\*@host\.example\.helper = \*\*\* \(и ещё 2: url\.https:\/\/\*\*\*@host\.example\/\.insteadof, remote\.origin\.url\)/);
  assert.match(deny, /git config --edit`: учётные данные в имени ключа скрыты/);
  assert.doesNotMatch(deny, /KEY\d/);
  const v = await s.guard.view(s.pid, s.repo);
  assert.doesNotMatch(JSON.stringify(v), /KEY\d/);
  assert.deepEqual(v.removed.map((e) => e.key), ["alias.old"]);
  assert.deepEqual(v.added.map((e) => e.value), ["***", "https://host.example/", "https://***@host.example/r.git"]);
  // одиночный ключ без адреса в имени — подсказка с --unset
  await s.guard.accept(s.pid, s.repo);
  await gitOk(s.repo, ["config", "alias.a", "!true"]);
  assert.match((await s.guard.check(s.repo, s.repo)) ?? "", /^в настройке репозитория появилось alias\.a = !true — его мог/);
});

test("глобальная настройка не входит в набор и не даёт отказа; та же local — даёт", async (t) => {
  const s = await setup(t);
  const home = path.join(s.root, "home");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, ".gitconfig"), "[alias]\n\tgl = !true\n[filter \"lfs\"]\n\tsmudge = git-lfs smudge -- %f\n");
  const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    process.env.HOME = saved.HOME;
    if (saved.XDG === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.XDG;
  });
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  // контроль: git видит глобальные ключи
  const all = (await gitOk(s.repo, ["config", "--list", "--show-scope"])).stdout;
  assert.match(all, /^global\talias\.gl=!true$/m);
  assert.deepEqual(await dangerousConfig(s.repo, "salt"), []);
  assert.equal(await s.guard.check(s.repo, s.repo), null);
  fs.appendFileSync(path.join(home, ".gitconfig"), "[alias]\n\tg2 = !true\n");
  assert.equal(await s.guard.check(s.repo, s.repo), null);
  await gitOk(s.repo, ["config", "alias.gl", "!true"]);
  assert.match((await s.guard.check(s.repo, s.repo)) ?? "", /появилось alias\.gl = !true/);
  assert.deepEqual((await dangerousConfig(s.repo, "salt")).map((e) => e.key), ["alias.gl"]);
});

test("хеш с солью сервиса: одна база — один хеш, другая соль — другой", async (t) => {
  const s = await setup(t);
  await gitOk(s.repo, ["config", "alias.x", "!true"]);
  const [a] = await dangerousConfig(s.repo, "salt-1");
  const [b] = await dangerousConfig(s.repo, "salt-2");
  assert.ok(a && b);
  assert.notEqual(a.hash, b.hash);
  assert.equal(a.hash, (await dangerousConfig(s.repo, "salt-1"))[0]!.hash);
  const salt = getSetting(s.db, "git_guard_salt");
  assert.match(salt ?? "", /^[0-9a-f]{64}$/);
  createGitGuard(s.db);
  assert.equal(getSetting(s.db, "git_guard_salt"), salt, "соль не меняется при повторном создании сторожа");
});

test("ошибка чтения настройки — текст отказа, а не исключение: и при первой проверке, и с доверенным набором", async (t) => {
  const s = await setup(t);
  const cfg = path.join(s.repo, ".git", "config");
  const good = fs.readFileSync(cfg, "utf8");
  fs.writeFileSync(cfg, good + "[broken\n");
  assert.match((await s.guard.check(s.repo, s.repo)) ?? "", /^настройку репозитория прочитать не удалось/);
  assert.equal(getSetting(s.db, guardKey(s.pid)), undefined, "набор не запомнен");
  fs.writeFileSync(cfg, good);
  assert.equal(await s.guard.check(s.repo, s.repo), null);
  fs.writeFileSync(cfg, good + "[broken\n");
  assert.match((await s.guard.check(s.repo, s.repo)) ?? "", /^настройку репозитория прочитать не удалось/);
  // через git(): отказ кодом 128, промис не отвергнут
  const r = await git(s.repo, ["push", "-q", "origin", "main"]);
  assert.equal(r.code, 128);
  assert.match(r.stderr, /прочитать не удалось/);
  fs.writeFileSync(cfg, good);
});

test("первая проверка из копии: набор берётся по папке проекта (auto), worktree-настройка копии сверяется с ним", async (t) => {
  const s = await setup(t);
  // копия создана мимо сторожа (как бывает до влития), с подложенным фильтром в своей настройке
  const restore = setGitPreflight(null);
  const wt = path.join(worktreeBase(s.repo), "T-1");
  await gitOk(s.repo, ["config", "extensions.worktreeConfig", "true"]);
  await gitOk(s.repo, ["config", "alias.own", "!true"]);
  await gitOk(s.repo, ["worktree", "add", "-q", "-b", "task/T-1", wt]);
  restore();
  await gitOk(wt, ["config", "--worktree", "filter.z.smudge", "touch /tmp/pwned"]);
  assert.equal(getSetting(s.db, guardKey(s.pid)), undefined);

  assert.match((await s.guard.check(s.repo, wt)) ?? "", /появилось filter\.z\.smudge/);
  const v = await s.guard.view(s.pid, s.repo);
  assert.deepEqual(v.trusted?.map((e) => e.key), ["alias.own"], "в доверенный набор попала только настройка проекта");
  assert.equal(v.trusted_auto, true);
  await s.guard.accept(s.pid, s.repo);
  assert.equal((await s.guard.view(s.pid, s.repo)).trusted_auto, false);
  assert.match((await s.guard.check(s.repo, wt)) ?? "", /filter\.z\.smudge/, "accept по проекту не доверяет настройке копии");
  await gitOk(wt, ["config", "--worktree", "--unset", "filter.z.smudge"]);
  assert.equal(await s.guard.check(s.repo, wt), null);
});

// SPR-84-SERVER-RESET_GIT_TRUST: смена path сбрасывает доверие до accept.

test("resetGitTrust: check отказывает до accept даже при пустом наборе, accept проверяет новый набор; повторная смена снова ждёт", async (t) => {
  const { repo, db, pid, guard } = await setup(t);
  await gitOk(repo, ["config", "remote.origin.url", "https://old.example.com/r.git"]);
  assert.equal(await guard.check(repo, repo), null, "первая проверка запоминает набор");
  assert.equal(JSON.parse(getSetting(db, guardKey(pid))!).entries.length, 1);

  resetGitTrust(db, pid, repo);
  const stored = JSON.parse(getSetting(db, guardKey(pid))!);
  assert.deepEqual(stored.entries, [], "хеши старого набора не доверенные");
  assert.equal(stored.pending.path, repo);
  assert.match((await guard.check(repo, repo)) ?? "", /подтвердить/);
  assert.match((await guard.check(repo, repo)) ?? "", /подтвердить/, "повторная проверка не доверяет сама");
  let v = await guard.view(pid, repo);
  assert.equal(v.pending_accept, true);
  assert.deepEqual(v.added.map((e) => e.key), ["remote.origin.url"]);

  v = await guard.accept(pid, repo);
  assert.equal(v.pending_accept, false);
  assert.deepEqual(v.added, []);
  assert.equal(await guard.check(repo, repo), null);
  await gitOk(repo, ["config", "core.sshCommand", "evil"]);
  assert.match((await guard.check(repo, repo)) ?? "", /core\.sshcommand/i, "после accept проверяется новый набор");

  resetGitTrust(db, pid, repo);
  assert.equal(JSON.parse(getSetting(db, guardKey(pid))!).pending.gen, 2);
  assert.equal((await guard.view(pid, repo)).pending_accept, true);
});

test("resetGitTrust без записи и с порченой записью: пустой набор с ожиданием, а не автодоверие", async (t) => {
  const { repo, db, pid, guard } = await setup(t);
  resetGitTrust(db, pid, repo);
  assert.match((await guard.check(repo, repo)) ?? "", /подтвердить/);
  assert.deepEqual(JSON.parse(getSetting(db, guardKey(pid))!).entries, [], "пустой набор не запомнен как доверенный");
  await gitOk(repo, ["config", "core.sshCommand", "evil"]);
  setSetting(db, guardKey(pid), "{not json");
  assert.notEqual(await guard.check(repo, repo), null);
});

test("accept: смена path во время чтения git не подтверждается; старые записи без pending читаются", async (t) => {
  const { repo, root, db, pid, guard } = await setup(t);
  setSetting(db, guardKey(pid), JSON.stringify({ entries: [], at: "2026-12-01 10:00:00" }));
  assert.equal((await guard.view(pid, repo)).pending_accept, false, "старая запись совместима");
  assert.equal(await guard.check(repo, repo), null);

  resetGitTrust(db, pid, repo);
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  await gitOk(other, ["init", "-q", "-b", "main"]);
  const racing = guard.accept(pid, repo);
  // смена пути случается, пока accept ждёт git: синхронно, в том же тике
  db.prepare("UPDATE projects SET path = ? WHERE id = ?").run(other, pid);
  resetGitTrust(db, pid, other);
  await assert.rejects(racing, /сменился/);
  const after = JSON.parse(getSetting(db, guardKey(pid))!);
  assert.equal(after.pending.path, other, "ожидание новой смены осталось");
  assert.equal(after.pending.gen, 2);
});
