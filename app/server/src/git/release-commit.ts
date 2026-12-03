import fs from "node:fs";
import path from "node:path";
import { git as execGit, type ExecResult, type RunOpts } from "./exec.ts";
import { advanceMain, type GitExec } from "./merge.ts";
import { worktreeBase } from "./worktree.ts";

/**
 * Предел на каждый вызов git коммита релиза (как GIT_TIMEOUT_MS релиза): всё идёт под замком очереди
 * слияния, и зависший git (хук, подпись, запрос пароля) иначе остановил бы слияния проекта навсегда.
 * Константа, а не опция: забытая опция не выключит предел.
 */
export const RELEASE_GIT_TIMEOUT_MS = 60_000;

export type ReleaseGitRunner = (cwd: string, args: string[], opts?: RunOpts) => Promise<ExecResult>;

export interface CommitFileOpts {
  /** папка проекта */
  repo: string;
  /** основная ветка проекта */
  main: string;
  /** путь файла относительно корня репозитория (например CHANGELOG.md) */
  file: string;
  /** новое содержимое по текущему; null — файла на основной ветке нет */
  update: (current: string | null) => string | Promise<string>;
  /** сообщение коммита */
  message: string;
  /** запуск git; подменяется только в тестах (предел по времени передаётся всегда) */
  git?: ReleaseGitRunner;
}

function shortDetail(out: string): string {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .slice(-2)
    .join(" ")
    .slice(0, 300);
}

/** Путь файла внутри репозитория: относительный, без выхода наверх. */
function checkFile(file: string): string {
  const norm = path.posix.normalize(file.replace(/\\/g, "/"));
  if (file.trim() === "" || path.isAbsolute(file) || norm === "." || norm === ".." || norm.startsWith("../")) {
    throw new Error(`release-commit: недопустимый путь файла «${file}»`);
  }
  return norm;
}

/**
 * Путь записи в рабочей копии `dir`: ни одна часть пути на диске не символьная ссылка (закоммиченная
 * ссылка увела бы запись за пределы копии), папки — папки, сам файл — обычный файл или его нет.
 */
function safeTarget(dir: string, file: string): string {
  const parts = file.split("/");
  let cur = dir;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break; // дальше пути нет — создадим сами
      throw err;
    }
    const last = i === parts.length - 1;
    if (st.isSymbolicLink() || (last ? !st.isFile() : !st.isDirectory())) {
      throw new Error(`release-commit: «${parts.slice(0, i + 1).join("/")}» на основной ветке — ${st.isSymbolicLink() ? "символьная ссылка" : "не " + (last ? "файл" : "папка")}, запись отклонена`);
    }
  }
  return path.join(dir, file);
}

/** Запуск git релиза: каждый вызов с пределом RELEASE_GIT_TIMEOUT_MS. */
interface Git {
  /** как есть, код смотрит вызывающий */
  raw: (cwd: string, args: string[]) => Promise<ExecResult>;
  /** код ≠ 0 или предел — ошибка */
  ok: (cwd: string, args: string[]) => Promise<ExecResult>;
  /** для advanceMain */
  exec: GitExec;
}

function releaseGit(runner: ReleaseGitRunner): Git {
  const opts: RunOpts = { timeoutMs: RELEASE_GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: "0" } };
  const raw = (cwd: string, args: string[]) => runner(cwd, args, opts);
  return {
    raw,
    ok: async (cwd, args) => {
      const r = await raw(cwd, args);
      if (r.code !== 0) throw new Error(`release-commit: git ${args[0]} — ${failText(r)}`);
      return r;
    },
    exec: { git: runner, opts },
  };
}

/** Причина сбоя git: предел по времени или последние строки вывода. */
function failText(r: ExecResult): string {
  if (r.timedOut) return `превышен предел ${RELEASE_GIT_TIMEOUT_MS / 1000} с`;
  return shortDetail(r.stderr + "\n" + r.stdout) || "код " + r.code;
}

/** Убрать рабочую копию релиза: и запись git о ней, и саму папку. */
async function dropCopy(g: Git, repo: string, dir: string): Promise<void> {
  if (fs.existsSync(dir)) await g.raw(repo, ["worktree", "remove", "--force", dir]);
  fs.rmSync(dir, { recursive: true, force: true });
  await g.raw(repo, ["worktree", "prune"]);
}

/**
 * Коммитит один файл на основную ветку, не трогая папку проекта: правка и коммит идут в отдельной
 * рабочей копии `<repo>-wt/.release`, затем основная ветка продвигается так же, как при слиянии задачи
 * (ff-only в папке проекта или сдвиг ссылки со сверкой старого значения).
 * Повторяема: если содержимое не меняется, коммита нет. Вызывать под замком очереди слияния
 * (MergeQueue.exclusive), чтобы не разойтись со слиянием задач.
 */
export async function commitFileOnMain(opts: CommitFileOpts): Promise<{ sha: string; changed: boolean }> {
  const { repo, main, message } = opts;
  const file = checkFile(opts.file);
  const g = releaseGit(opts.git ?? execGit);
  const mainRef = "refs/heads/" + main;
  const head = await g.raw(repo, ["rev-parse", "-q", "--verify", mainRef + "^{commit}"]);
  if (head.timedOut) throw new Error(`release-commit: git rev-parse — ${failText(head)}`);
  const old = head.stdout.trim();
  if (!old) throw new Error(`release-commit: нет основной ветки ${main} в ${repo}`);

  const entry = (await g.ok(repo, ["ls-tree", "-z", old, "--", file])).stdout.split("\0")[0] ?? "";
  const mode = entry.split(" ")[0] ?? "";
  if (entry !== "" && mode !== "100644" && mode !== "100755") {
    // 120000 — символьная ссылка: git show дал бы её цель, а запись ушла бы по ссылке
    throw new Error(`release-commit: «${file}» на основной ветке — не обычный файл (режим ${mode}), запись отклонена`);
  }
  const current = entry !== "" ? (await g.ok(repo, ["show", `${old}:${file}`])).stdout : null;
  const next = await opts.update(current);
  if (next === current) return { sha: old, changed: false };

  const dir = path.join(worktreeBase(repo), ".release");
  await dropCopy(g, repo, dir);
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const a = await g.raw(repo, ["worktree", "add", "--detach", dir, old]);
    if (a.code !== 0) throw new Error(`release-commit: не удалось создать ${dir}: ${failText(a)}`);
    const target = safeTarget(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // старый файл удаляется, новый создаётся с O_EXCL: по ссылке, подложенной между проверкой и записью, не пишет
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, next, { flag: "wx" });
    if (mode === "100755") fs.chmodSync(target, 0o755); // режим файла коммит не меняет
    await g.ok(dir, ["add", "--", file]);
    await g.ok(dir, ["commit", "-q", "-m", message]);
    const sha = (await g.ok(dir, ["rev-parse", "HEAD"])).stdout.trim();
    const r = await advanceMain(repo, main, old, sha, g.exec);
    if (!r.ok) throw new Error(`release-commit: не удалось продвинуть ${main} (${r.via}): ${r.detail || "git отказал"}`);
    return { sha, changed: true };
  } finally {
    // уборка не меняет исход: после сдвига main коммит уже сделан, а при отказе важна исходная ошибка
    try {
      await dropCopy(g, repo, dir);
    } catch (err) {
      console.warn(`release-commit: не удалось убрать ${dir}: ${(err as Error).message}`);
    }
  }
}
