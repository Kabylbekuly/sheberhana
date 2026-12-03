import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ProjectInspectionSchema } from "@sheberhana/shared";
import { inspectRepo } from "../src/projects/inspect.ts";
import type { InspectDeps } from "../src/projects/inspect.ts";

const none: InspectDeps = { findByPath: () => undefined };

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-insp-")));
}

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function put(root: string, rel: string, text: string): void {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

function commitAll(dir: string): void {
  g(dir, "add", "-A");
  g(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
}

/** Репозиторий на ветке branch с одним коммитом. */
function mkRepo(dir = tmp(), branch = "main"): string {
  g(dir, "init", "-q", "-b", branch);
  put(dir, "README.md", "x\n");
  commitAll(dir);
  return dir;
}

async function inspect(p: string, deps: InspectDeps = none) {
  return ProjectInspectionSchema.parse(await inspectRepo(p, deps));
}

function hasWarning(r: { warnings: string[] }, part: string): boolean {
  return r.warnings.some((w) => w.includes(part));
}

test("нет папки, файл, папка без git — без исключений и с понятным предупреждением", async () => {
  const base = tmp();
  const missing = path.join(base, "nope");
  const r1 = await inspect(missing);
  assert.equal(r1.exists, false);
  assert.equal(r1.is_dir, false);
  assert.equal(r1.is_git, false);
  assert.ok(hasWarning(r1, `Папки ${missing} нет`));
  assert.equal(r1.suggest.name.value, "");

  const file = path.join(base, "f.txt");
  fs.writeFileSync(file, "x");
  const r2 = await inspect(file);
  assert.equal(r2.exists, true);
  assert.equal(r2.is_dir, false);
  assert.ok(hasWarning(r2, `${file} — не папка`));

  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  const r3 = await inspect(plain);
  assert.equal(r3.exists, true);
  assert.equal(r3.is_dir, true);
  assert.equal(r3.is_git, false);
  assert.equal(r3.root, null);
  assert.ok(hasWarning(r3, "не git-репозиторий (нет .git). Создайте репозиторий: git init"));
});

test("подпапка репозитория: корень, предупреждение, предложения по корню", async () => {
  const repo = tmp();
  put(repo, "package.json", JSON.stringify({ scripts: { test: "node --test" } }));
  put(repo, "package-lock.json", "{}");
  put(repo, "src/a.ts", "x\n");
  mkRepo(repo);
  const r = await inspect(path.join(repo, "src"));
  assert.equal(r.is_git, true);
  assert.equal(r.is_root, false);
  assert.equal(r.root, repo);
  assert.ok(hasWarning(r, `Это подпапка репозитория. Корень — ${repo}, подключать нужно его`));
  assert.equal(r.suggest.name.value, path.basename(repo));
  assert.equal(r.suggest.name.why, "имя папки");
  assert.equal(r.suggest.check.value, "npm test");
  assert.ok(r.stacks.some((s) => s.kind === "npm" && s.dir === ""));
  assert.equal(r.current_branch, "main");
  assert.equal(r.dirty_count, 0);
});

test("ветки: origin/HEAD, master без remote, текущая, пустой репозиторий", async () => {
  // master без remote, текущая — feature
  const m = mkRepo(tmp(), "master");
  g(m, "checkout", "-q", "-b", "feature");
  const r1 = await inspect(m);
  assert.equal(r1.is_root, true);
  assert.equal(r1.current_branch, "feature");
  assert.deepEqual(r1.suggest.main_branch, { value: "master", why: "есть ветка master" });
  assert.ok(hasWarning(r1, "Текущая ветка feature, а основная — master"));

  // клон: основная — из origin/HEAD
  const origin = mkRepo(tmp(), "trunk");
  const clone = path.join(tmp(), "clone");
  g(os.tmpdir(), "clone", "-q", origin, clone);
  const r2 = await inspect(clone);
  assert.deepEqual(r2.suggest.main_branch, { value: "trunk", why: "origin/HEAD" });
  assert.equal(r2.current_branch, "trunk");

  // пустой репозиторий без коммитов
  const empty = tmp();
  g(empty, "init", "-q", "-b", "dev");
  const r3 = await inspect(empty);
  assert.equal(r3.is_git, true);
  assert.equal(r3.current_branch, "dev");
  assert.deepEqual(r3.suggest.main_branch, { value: "dev", why: "других веток нет — текущая" });

  // detached HEAD
  const d = mkRepo();
  g(d, "checkout", "-q", "--detach");
  const r4 = await inspect(d);
  assert.equal(r4.current_branch, null);
  assert.equal(r4.suggest.main_branch.value, "main");
  assert.ok(hasWarning(r4, "detached"));
});

test("незакоммиченный файл виден", async () => {
  const repo = mkRepo();
  put(repo, "new file.txt", "x");
  const r = await inspect(repo);
  assert.equal(r.dirty_count, 1);
  assert.deepEqual(r.dirty, ["new file.txt"]);
  assert.ok(hasWarning(r, "Есть незакоммиченные изменения (1): задачи начнутся от последнего коммита, без них"));
});

test("уже подключён: активный и отключённый проект", async () => {
  const repo = mkRepo();
  const asked: string[] = [];
  const r1 = await inspect(path.join(repo, "."), {
    findByPath: (root: string) => {
      asked.push(root);
      return root === repo ? { id: 7, name: "demo" } : undefined;
    },
  });
  assert.deepEqual(asked, [repo]);
  assert.deepEqual(r1.connected, { id: 7, name: "demo", archived: false });
  assert.ok(hasWarning(r1, "Папка уже подключена как проект «demo»"));

  const r2 = await inspect(repo, { findByPath: () => ({ id: 8, name: "old", archived: true }) });
  assert.deepEqual(r2.connected, { id: 8, name: "old", archived: true });
  assert.ok(hasWarning(r2, "верните его в списке проектов"));

  const r3 = await inspect(repo);
  assert.equal(r3.connected, null);
});

test("доска kit и package.json: команды и check из kit, зоны из стека", async () => {
  const repo = tmp();
  put(repo, "package.json", JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc" } }));
  put(repo, "package-lock.json", "{}");
  put(repo, "sheberhana/commands.txt", "# команды\nmake\n\nnpm test\n");
  put(
    repo,
    "sheberhana/PROJECT.md",
    [
      "# Проект",
      "",
      "## Области и проверки",
      "",
      "| AREA | Что это | Где | `check` |",
      "|---|---|---|---|",
      "| `WEB` | сайт | `web/` | `make test` |",
      "",
    ].join("\n"),
  );
  put(repo, "sheberhana/new/SPR-1-WEB-A.md", "a\n");
  put(repo, "sheberhana/new/SPR-1-WEB-B.md", "b\n");
  put(repo, "sheberhana/done/SPR-1-WEB-C.md", "c\n");
  mkRepo(repo);

  const r = await inspect(repo);
  assert.ok(r.kit);
  assert.deepEqual(r.kit.counts, { new: 2, work: 0, review: 0, hold: 0, done: 1, old: 0 });
  assert.deepEqual(r.suggest.commands, { value: ["make", "npm test"], why: "sheberhana/commands.txt" });
  assert.deepEqual(r.suggest.check, { value: "make test", why: "sheberhana/PROJECT.md" });
  // setup.sh нет — setup из стека
  assert.equal(r.suggest.setup.value, "npm ci");
  assert.deepEqual(r.suggest.conflict_zones.value, ["package-lock.json", "package.json"]);
  assert.ok(hasWarning(r, "Найдена доска kit: new 2, work 0, review 0, hold 0, done 1, old 0"));
  assert.ok(r.stacks.some((s) => s.kind === "npm"));
});

test("путь с пробелом и кавычкой", async () => {
  const dir = path.join(tmp(), `my "repo" it's`);
  fs.mkdirSync(dir);
  mkRepo(dir);
  put(dir, "a b'c.txt", "x");
  const r = await inspect(dir);
  assert.equal(r.is_git, true);
  assert.equal(r.is_root, true);
  assert.equal(r.root, dir);
  assert.equal(r.suggest.name.value, `my "repo" it's`);
  assert.deepEqual(r.dirty, ["a b'c.txt"]);
  assert.equal(r.current_branch, "main");
});
