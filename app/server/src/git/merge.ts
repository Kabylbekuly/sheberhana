import fs from "node:fs";
import path from "node:path";
import { git, gitOk, gitPreflight, sh, type ExecResult, type RunOpts } from "./exec.ts";
import { branchExists, currentBranch, removeTaskWorktree, taskWorktree, worktreeBase } from "./worktree.ts";
import { assertWorktreeGitFile } from "./worktree-check.ts";

/** Куда и как влито: ветка папки проекта и способ продвижения основной ветки. */
export interface MergeTarget {
  /** основная ветка, в которую влито */
  branch: string;
  /** на какой ветке стоит папка проекта («HEAD» — отсоединённая) */
  folder_branch: string;
  /** ff — ff-only в папке проекта (она на основной ветке); ref — сдвиг ссылки, рабочие копии не тронуты */
  via?: "ff" | "ref";
}

/** Синхронизация с удалённым репозиторием при слиянии. */
export interface RemoteSync {
  /** Основная ветка подтянута из удалённого (там были новые коммиты). */
  pulled: boolean;
  /** Основная ветка отправлена в удалённый. */
  pushed: boolean;
  /** Что пошло не так; пусто — всё хорошо. */
  problem: string;
}

export type MergeOutcome =
  | { kind: "merged"; sha: string; target?: MergeTarget; sync?: RemoteSync }
  | { kind: "already"; sha: string; target?: MergeTarget; sync?: RemoteSync }
  | { kind: "no_branch" }
  | { kind: "conflict"; detail: string }
  | { kind: "check_failed"; output: string; failed?: string[] }
  | { kind: "ff_failed"; detail: string };

export interface MergeOpts {
  repo: string;
  id: string;
  title: string;
  setup?: string;
  /** основная ветка проекта; без неё — ветка, на которой стоит папка проекта */
  mainBranch?: string;
  verify: (dir: string) => Promise<{ ok: boolean; output: string; failed?: string[] }>;
  /** Удалённый репозиторий (обычно origin): перед слиянием подтянуть основную ветку, после — отправить. */
  remote?: string;
}

const NET = { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 120_000 };

function lastLines(r: { stdout: string; stderr: string; code: number }): string {
  return shortDetail(r.stderr + "\n" + r.stdout) || `код ${r.code}`;
}

/**
 * Подтягивает основную ветку из удалённого: fetch и, если там новее, продвижение локальной ветки вперёд.
 * Разошлись или сеть недоступна — локальное слияние идёт как обычно, но отправлять нельзя.
 */
async function pullMain(repo: string, remote: string, main: string): Promise<{ pulled: boolean; problem: string }> {
  const f = await git(repo, ["fetch", "-q", remote, main], NET);
  if (f.code !== 0) return { pulled: false, problem: `не удалось получить ${remote}/${main}: ${lastLines(f)}` };
  const theirs = (await git(repo, ["rev-parse", "-q", "--verify", `refs/remotes/${remote}/${main}`])).stdout.trim();
  if (!theirs) return { pulled: false, problem: "" };
  const mainRef = "refs/heads/" + main;
  if ((await git(repo, ["merge-base", "--is-ancestor", theirs, mainRef])).code === 0) return { pulled: false, problem: "" };
  if ((await git(repo, ["merge-base", "--is-ancestor", mainRef, theirs])).code !== 0) {
    return { pulled: false, problem: `${main} и ${remote}/${main} разошлись — сведите их вручную (git pull), потом слияния снова будут отправляться` };
  }
  const old = await refSha(repo, mainRef);
  const a = await advanceMain(repo, main, old, theirs, PLAIN_GIT);
  if (!a.ok) return { pulled: false, problem: `не удалось подтянуть ${remote}/${main}: ${a.detail}` };
  return { pulled: true, problem: "" };
}

function conflictDetail(out: string): string {
  return out
    .split("\n")
    .filter((l) => /conflict/i.test(l))
    .slice(0, 3)
    .join(" ")
    .slice(0, 200);
}

function shortDetail(out: string): string {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .slice(-2)
    .join(" ")
    .slice(0, 200);
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

async function prepareMergeCopy(repo: string, mw: string, base: string, setup?: string): Promise<void> {
  if (fs.existsSync(mw)) {
    await git(mw, ["merge", "--abort"]);
    const r = await git(mw, ["reset", "--hard", "-q"]);
    const c = r.code === 0 ? await git(mw, ["checkout", "-q", "--detach", base]) : r;
    if (c.code !== 0) throw new Error("merge: не удалось подготовить " + mw);
    return;
  }
  fs.mkdirSync(path.dirname(mw), { recursive: true });
  const r = await git(repo, ["worktree", "add", "--detach", mw, base]);
  if (r.code !== 0 || !fs.existsSync(mw)) throw new Error("merge: не удалось создать " + mw);
  if (setup && setup.trim() !== "") await sh(mw, setup);
}

async function refSha(repo: string, ref: string, short = false): Promise<string> {
  const args = short ? ["rev-parse", "--short", ref] : ["rev-parse", ref];
  return (await gitOk(repo, args)).stdout.trim();
}

/**
 * Продвигает основную ветку до sha. Если она выгружена в папке проекта — ff-only там, как раньше
 * (незакоммиченные правки git сохраняет или отказывает). Иначе — только ссылка с проверкой старого
 * значения: ни папку проекта на другой ветке, ни чужой worktree не трогаем.
 * Экспортирована для коммита релиза (git/release-commit.ts) — тот же способ продвижения.
 * `exec` обязателен: релиз передаёт запуск с пределом по времени (идёт под замком очереди),
 * слияние задач — прежний запуск без предела (PLAIN_GIT).
 */
export async function advanceMain(repo: string, main: string, old: string, sha: string, exec: GitExec): Promise<{ ok: boolean; via: "ff" | "ref"; detail: string }> {
  let last = await advanceOnce(repo, main, old, sha, exec);
  // «cannot lock ref» — соседний git держит ссылку: повторяем до ADVANCE_TRIES раз с короткой паузой; другие ошибки — сразу
  for (let n = 1; !last.ok && last.lock && n < ADVANCE_TRIES; n++) {
    await new Promise((r) => setTimeout(r, advancePauseMs));
    last = await advanceOnce(repo, main, old, sha, exec);
  }
  return { ok: last.ok, via: last.via, detail: last.detail };
}

/** Сколько всего попыток продвинуть ветку при «cannot lock ref». */
export const ADVANCE_TRIES = 3;
let advancePauseMs = 150;
/** Пауза между попытками (мс); в тестах — 0. Возвращает прежнее значение. */
export function setAdvancePauseMs(ms: number): number {
  const old = advancePauseMs;
  advancePauseMs = ms;
  return old;
}

async function advanceOnce(repo: string, main: string, old: string, sha: string, exec: GitExec): Promise<{ ok: boolean; via: "ff" | "ref"; detail: string; lock: boolean }> {
  const where = await mainWorktree(repo, main, exec);
  if (where !== null && samePath(where, repo)) {
    const ff = await exec.git(repo, ["merge", "--ff-only", sha], exec.opts);
    return { ok: ff.code === 0, via: "ff", detail: execDetail(ff), lock: isLockError(ff) };
  }
  const u = await exec.git(repo, ["update-ref", "-m", "sheberhana: merge into " + main, "refs/heads/" + main, sha, old], exec.opts);
  return { ok: u.code === 0, via: "ref", detail: execDetail(u), lock: isLockError(u) };
}

function isLockError(r: ExecResult): boolean {
  return r.code !== 0 && /cannot lock ref/i.test(r.stdout + "\n" + r.stderr);
}

function execDetail(r: ExecResult): string {
  const d = shortDetail(r.stdout + "\n" + r.stderr);
  return r.timedOut ? ("превышен предел по времени " + d).trim() : d;
}

/** Как запускать git в advanceMain: сам запуск и его опции (предел по времени). */
export interface GitExec {
  git: (cwd: string, args: string[], opts?: RunOpts) => Promise<ExecResult>;
  opts: RunOpts;
}

/** Прежний запуск слияния задач: exec.git без предела. */
const PLAIN_GIT: GitExec = { git, opts: {} };

/** Папка, где выгружена ветка (как branchWorktree), но через переданный запуск git. */
async function mainWorktree(repo: string, branch: string, exec: GitExec): Promise<string | null> {
  const r = await exec.git(repo, ["worktree", "list", "--porcelain"], exec.opts);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "git worktree list: код " + r.code);
  let cur = "";
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("worktree ")) cur = line.slice("worktree ".length);
    else if (line === "branch refs/heads/" + branch) return cur;
  }
  return null;
}

export async function mergeTaskBranch(opts: MergeOpts): Promise<MergeOutcome> {
  const { repo, id, title } = opts;
  const br = "task/" + id;
  if (!(await branchExists(repo, br))) return { kind: "no_branch" };

  const folder = await currentBranch(repo);
  const main = opts.mainBranch && opts.mainBranch.trim() !== "" ? opts.mainBranch.trim() : folder;
  if (main === "HEAD" || !(await branchExists(repo, main))) {
    throw new Error(`merge: нет основной ветки ${main} в ${repo}`);
  }
  const mainRef = "refs/heads/" + main;
  const target: MergeTarget = { branch: main, folder_branch: folder };

  // до fetch и слияния: файл .git копии задачи и сторож настройки (папка проекта и копия слияния со своей
  // worktree-настройкой). Отказ — исключение: очередь слияния показывает его текстом в задаче.
  assertWorktreeGitFile(taskWorktree(repo, id));
  const mwDir = path.join(worktreeBase(repo), ".merge");
  assertWorktreeGitFile(mwDir);
  const deny = (await gitPreflight(repo)) ?? (fs.existsSync(mwDir) ? await gitPreflight(repo, mwDir) : null);
  if (deny !== null) throw new Error("слияние остановлено: " + deny);

  const sync: RemoteSync | undefined = opts.remote ? { pulled: false, pushed: false, problem: "" } : undefined;
  if (opts.remote && sync) Object.assign(sync, await pullMain(repo, opts.remote, main));

  const already = (await git(repo, ["merge-base", "--is-ancestor", br, mainRef])).code === 0;
  if (!already) {
    const mw = mwDir;
    const base = await refSha(repo, mainRef);
    await prepareMergeCopy(repo, mw, base, opts.setup);

    const m = await git(mw, ["merge", "--no-ff", "-m", "Merge " + br + ": " + title, br]);
    if (m.code !== 0) {
      await git(mw, ["merge", "--abort"]);
      return { kind: "conflict", detail: conflictDetail(m.stdout + "\n" + m.stderr) };
    }

    const v = await opts.verify(mw);
    if (!v.ok) return { kind: "check_failed", output: v.output, ...(v.failed?.length ? { failed: v.failed } : {}) };

    const sha = (await gitOk(mw, ["rev-parse", "HEAD"])).stdout.trim();
    const a = await advanceMain(repo, main, base, sha, PLAIN_GIT);
    if (!a.ok) return { kind: "ff_failed", detail: a.detail };
    target.via = a.via;
  }

  if (opts.remote && sync && sync.problem === "") {
    const p = await git(repo, ["push", "-q", opts.remote, `${mainRef}:${mainRef}`], NET);
    if (p.code === 0) sync.pushed = true;
    else sync.problem = `не удалось отправить ${main} в ${opts.remote}: ${lastLines(p)}`;
  }

  const sha = await refSha(repo, mainRef, true);
  await removeTaskWorktree(repo, id, main);
  const extra = sync ? { sync } : {};
  return already ? { kind: "already", sha, target, ...extra } : { kind: "merged", sha, target, ...extra };
}
