import fs from "node:fs";
import path from "node:path";
import { git, gitOk, sh } from "./exec.ts";
import { assertWorktreeGitFile } from "./worktree-check.ts";

export async function repoRoot(dir: string): Promise<string> {
  return (await gitOk(dir, ["rev-parse", "--show-toplevel"])).stdout.trim();
}

export function worktreeBase(repo: string): string {
  return path.join(path.dirname(repo), path.basename(repo) + "-wt");
}

export function taskWorktree(repo: string, id: string): string {
  return path.join(worktreeBase(repo), id);
}

export function taskFilePath(repo: string, id: string): string {
  return path.join(worktreeBase(repo), ".tasks", id + ".md");
}

export function taskDir(repo: string, id: string): string {
  const wt = taskWorktree(repo, id);
  return fs.existsSync(wt) ? wt : repo;
}

export async function currentBranch(repo: string): Promise<string> {
  return (await gitOk(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
}

export async function headSha(repo: string, short = false): Promise<string> {
  const args = short ? ["rev-parse", "--short", "HEAD"] : ["rev-parse", "HEAD"];
  return (await gitOk(repo, args)).stdout.trim();
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await git(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch])).code === 0;
}

/** Ветка есть или создана от base (ссылка, без рабочей копии); false — создать не удалось. */
export async function ensureBranch(repo: string, branch: string, base: string): Promise<boolean> {
  if (await branchExists(repo, branch)) return true;
  await git(repo, ["branch", branch, "refs/heads/" + base]);
  // гонка: ветку мог создать соседний исполнитель — тогда она тоже годится
  return branchExists(repo, branch);
}

/** Убирает только рабочую копию задачи, ветка остаётся (повторный вызов безопасен). */
export async function dropTaskWorktree(repo: string, id: string): Promise<void> {
  const wt = taskWorktree(repo, id);
  if (!fs.existsSync(wt)) return;
  assertWorktreeGitFile(wt);
  await git(repo, ["worktree", "remove", "--force", wt]);
}

/** Папка, где выгружена ветка (путь worktree), или null, если ветка нигде не стоит. */
export async function branchWorktree(repo: string, branch: string): Promise<string | null> {
  const out = (await gitOk(repo, ["worktree", "list", "--porcelain"])).stdout;
  let cur = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) cur = line.slice("worktree ".length);
    else if (line === "branch refs/heads/" + branch) return cur;
  }
  return null;
}

// Новая ветка задачи — от основной ветки проекта, а не от того, что выбрано в папке проекта.
// Без base или если такой ветки нет — от HEAD, как раньше.
async function startPoint(repo: string, base?: string): Promise<string[]> {
  if (base && base.trim() !== "" && (await branchExists(repo, base))) return ["refs/heads/" + base];
  return [];
}

/** Как старая ветка задачи догнана до основной. */
export interface BranchRefresh {
  /** reset — своих коммитов не было, ветка пересоздана от основной; merge — основная влита в ветку */
  mode: "reset" | "merge";
  /** на сколько коммитов ветка отставала от основной */
  behind: number;
}

export interface EnsureResult {
  path: string;
  created: boolean;
  setupError?: string;
  refreshed?: BranchRefresh;
  /** влить основную ветку не удалось: конфликт (слияние отменено, копия на старой ветке) */
  conflict?: string;
  /** настройку прервала остановка (signal): копия убрана, ветка цела */
  stopped?: boolean;
}

async function countRange(repo: string, range: string): Promise<number> {
  const r = await git(repo, ["rev-list", "--count", range]);
  const n = Number.parseInt(r.stdout.trim(), 10);
  return r.code === 0 && Number.isFinite(n) ? n : 0;
}

const LOCK_FILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock", "poetry.lock"];

// Не допускаем перехода через симлинки ни в источнике, ни в назначении.
function safeClonePath(root: string, relative: string): boolean {
  if (path.isAbsolute(relative) || relative.includes("\\") || relative.includes("\0")) return false;
  let cur = root;
  for (const part of relative.split("/")) {
    if (!part || part === "." || part === ".." || part === ".git") return false;
    cur = path.join(cur, part);
    if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return true;
}

export function sameLocks(repo: string, wt: string, relative: string): boolean {
  let directory = path.dirname(relative);
  while (true) {
    let found = false;
    for (const name of LOCK_FILES) {
      const rel = path.join(directory, name);
      const a = path.join(repo, rel);
      const b = path.join(wt, rel);
      if (!fs.existsSync(a) && !fs.existsSync(b)) continue;
      found = true;
      if (!fs.existsSync(a) || !fs.existsSync(b) || !safeClonePath(repo, rel) || !safeClonePath(wt, rel) ||
          !fs.readFileSync(a).equals(fs.readFileSync(b))) return false;
    }
    if (found) return true;
    if (directory === ".") return false;
    directory = path.dirname(directory);
  }
}

/** Служебная отметка «подготовка идёт/сорвалась» лежит вне копии, в worktreeBase/.setup/. */
function setupMarker(repo: string, id: string): string {
  return path.join(worktreeBase(repo), ".setup", id);
}

/** Убирает свежую недоподготовленную копию (ветка остаётся); true — копии больше нет, отметка снята. */
async function dropFreshWorktree(repo: string, wt: string, id: string): Promise<boolean> {
  await git(repo, ["worktree", "remove", "--force", wt]);
  if (fs.existsSync(wt)) {
    try {
      fs.rmSync(wt, { recursive: true, force: true });
    } catch { /* остаток проверим ниже */ }
    await git(repo, ["worktree", "prune"]);
  }
  if (fs.existsSync(wt)) return false;
  fs.rmSync(setupMarker(repo, id), { force: true });
  return true;
}

const shellQuote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'";

export async function ensureTaskWorktree(
  repo: string,
  id: string,
  opts: { setup?: string; base?: string; signal?: AbortSignal; setupTimeoutMs?: number;
    clone_paths?: string[]; log?: (message: string) => void } = {},
): Promise<EnsureResult> {
  const wt = taskWorktree(repo, id);
  if (fs.existsSync(wt)) {
    // отметка вне копии: прошлая подготовка не дошла до конца, а убрать остаток не удалось
    if (fs.existsSync(setupMarker(repo, id)) && !(await dropFreshWorktree(repo, wt, id))) {
      return { path: wt, created: false, setupError: `прошлая подготовка копии не завершена, убрать её не удалось: удалите ${wt} вручную` };
    }
    if (fs.existsSync(wt)) return { path: wt, created: false };
  }
  fs.mkdirSync(worktreeBase(repo), { recursive: true });
  const branch = "task/" + id;
  const existing = await branchExists(repo, branch);
  const base = opts.base && opts.base.trim() !== "" && (await branchExists(repo, opts.base)) ? opts.base : "";
  let refreshed: BranchRefresh | undefined;
  let needMerge = false;
  if (existing && base && base !== branch) {
    const baseRef = "refs/heads/" + base;
    const behind = await countRange(repo, `refs/heads/${branch}..${baseRef}`);
    if (behind > 0) {
      const ahead = await countRange(repo, `${baseRef}..refs/heads/${branch}`);
      if (ahead === 0) {
        const u = await git(repo, ["branch", "-f", branch, baseRef]);
        if (u.code === 0) refreshed = { mode: "reset", behind };
      } else {
        needMerge = true;
        refreshed = { mode: "merge", behind };
      }
    }
  }
  const r = existing
    ? await git(repo, ["worktree", "add", wt, branch])
    : await git(repo, ["worktree", "add", wt, "-b", branch, ...(await startPoint(repo, opts.base))]);
  if (r.code !== 0 || !fs.existsSync(wt)) throw new Error(failText(wt, r.stderr));
  const out: EnsureResult = { path: wt, created: true };
  if (refreshed) out.refreshed = refreshed;
  if (needMerge) {
    const m = await git(wt, ["merge", "--no-edit", "-m", `Merge ${base} into ${branch}`, "refs/heads/" + base]);
    if (m.code !== 0) {
      await git(wt, ["merge", "--abort"]);
      delete out.refreshed;
      const text = (m.stdout + "\n" + m.stderr)
        .split("\n")
        .filter((l) => /conflict/i.test(l))
        .slice(0, 3)
        .join(" ")
        .slice(0, 200);
      out.conflict = text || "слияние не удалось";
    }
  }
  let cloned = (opts.clone_paths?.length ?? 0) > 0;
  for (const relative of opts.clone_paths ?? []) {
    const src = path.join(repo, relative);
    const dest = path.join(wt, relative);
    try {
      if (!safeClonePath(repo, relative) || !safeClonePath(wt, relative) ||
          !fs.statSync(src).isDirectory() || fs.existsSync(dest) ||
          (await git(repo, ["check-ignore", "-q", "--", relative])).code !== 0 ||
          (await git(repo, ["ls-files", "--", relative])).stdout.trim() !== "") {
        throw new Error("путь не является отсутствующей в копии игнорируемой папкой");
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const c = await sh(wt, `cp -cR ${shellQuote(src)} ${shellQuote(dest)}`, {
        timeoutMs: opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (c.aborted) {
        await git(repo, ["worktree", "remove", "--force", wt]);
        out.stopped = true;
        return out;
      }
      if (c.code !== 0 || c.timedOut) {
        fs.rmSync(dest, { recursive: true, force: true });
        throw new Error(c.stderr.trim() || "cp -cR не выполнен");
      }
      if (!sameLocks(repo, wt, relative)) {
        cloned = false;
        opts.log?.(`клон ${relative}: lock-файлы отсутствуют или различаются, обычный setup`);
      }
    } catch (e) {
      cloned = false;
      opts.log?.(`клон ${relative}: ${e instanceof Error ? e.message : String(e)}; обычный setup`);
    }
  }
  if (opts.setup && opts.setup.trim() !== "") {
    const limit = opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS;
    const marker = setupMarker(repo, id);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "setup не завершён\n");
    opts.log?.(`setup: начало${cloned ? " (после клона " + (opts.clone_paths ?? []).join(", ") + ")" : ""}, предел ${minutes(limit)} мин`);
    const started = Date.now();
    const s = await sh(wt, opts.setup, {
      timeoutMs: limit,
      env: { SHEBERHANA_PROJECT_ROOT: path.resolve(repo) },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const took = `${((Date.now() - started) / 1000).toFixed(1)} с`;
    const tail = outputTail(s.stdout + "\n" + s.stderr);
    if (s.aborted) {
      // остановка: недонастроенную копию убираем (ветка остаётся), чтобы при следующем взятии setup прошёл заново
      opts.log?.(`setup: остановлен (${took})${tail ? ": " + tail : ""}`);
      await dropFreshWorktree(repo, wt, id);
      out.stopped = true;
    } else {
      if (s.timedOut) {
        out.setupError = `настройка рабочей копии не уложилась в ${minutes(limit)} мин${tail ? ": " + tail : ""}`;
      } else if (s.code !== 0) {
        out.setupError = outputTail(s.stderr || s.stdout) || "setup завершился с кодом " + s.code;
      }
      if (out.setupError) {
        opts.log?.(`setup: ошибка (${took}): ${out.setupError}`);
        await dropFreshWorktree(repo, wt, id);
      } else {
        opts.log?.(`setup: успех (${took})${tail ? ": " + tail : ""}`);
        fs.rmSync(marker, { force: true });
      }
    }
  } else if (cloned) opts.log?.(`клон ${(opts.clone_paths ?? []).join(", ")}: setup не задан`);
  return out;
}

/** Предел по времени для настройки рабочей копии (project.setup). */
export const SETUP_TIMEOUT_MS = 10 * 60_000;

function minutes(ms: number): string {
  return String(Number((ms / 60_000).toFixed(2)));
}

/** Последние строки вывода — для причины в setupError. */
function outputTail(text: string, lines = 5, max = 500): string {
  const t = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-lines)
    .join(" | ");
  return t.length > max ? t.slice(-max) : t;
}

export async function ensureReviewWorktree(repo: string, id: string): Promise<string> {
  const wt = taskWorktree(repo, id);
  if (fs.existsSync(wt)) return wt;
  const branch = "task/" + id;
  if (!(await branchExists(repo, branch))) {
    throw new Error("проверить нельзя: нет рабочей копии " + wt + " и ветки " + branch);
  }
  fs.mkdirSync(worktreeBase(repo), { recursive: true });
  const r = await git(repo, ["worktree", "add", wt, branch]);
  if (r.code !== 0 || !fs.existsSync(wt)) throw new Error(failText(wt, r.stderr));
  return wt;
}

/** Ошибка создания копии с причиной git (отказ сторожа настройки должен дойти до задачи). */
function failText(wt: string, stderr: string): string {
  const why = stderr.trim();
  return "не удалось создать worktree " + wt + (why ? ": " + why : "");
}

/** Причина технической паузы: сохраняет префикс для hold_auto и «Ждёт меня». */
export function worktreeHoldReason(wt: string, error: unknown): string {
  const message = (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim();
  const reason = (message.startsWith("не удалось создать worktree") ? message : failText(wt, message))
    .replace(/\s+/g, " ").trim();
  return reason.length > 600 ? reason.slice(0, 599) + "…" : reason;
}

export async function isClean(dir: string): Promise<boolean> {
  return (await gitOk(dir, ["status", "--porcelain"])).stdout.trim() === "";
}

/**
 * Убирает копию задачи и её ветку. С mainBranch ветка удаляется, только если влита в неё:
 * branch -d сверяет с HEAD папки проекта, а та может стоять на другой ветке.
 */
export async function removeTaskWorktree(repo: string, id: string, mainBranch?: string): Promise<void> {
  const br = "task/" + id;
  // подменённый .git копии: ни удаления копии, ни ветки — владелец смотрит сам
  assertWorktreeGitFile(taskWorktree(repo, id));
  await git(repo, ["worktree", "remove", "--force", taskWorktree(repo, id)]);
  if (mainBranch && (await branchExists(repo, br))) {
    const merged = (await git(repo, ["merge-base", "--is-ancestor", "refs/heads/" + br, "refs/heads/" + mainBranch])).code === 0;
    if (merged) await git(repo, ["branch", "-D", br]);
    return;
  }
  await git(repo, ["branch", "-d", br]);
}

/** Папка экзамена модели по задаче: рядом с копиями задач, `exam-<экзамен>-<задача>`. */
export function examWorktree(repo: string, examId: number, id: string): string {
  return path.join(worktreeBase(repo), `exam-${examId}-${id}`);
}

/** Ветка экзамена: не `task/…`, чтобы не путаться с ветками задач и очередью слияния. */
export function examBranch(examId: number, id: string): string {
  return `exam/${examId}/${id}`;
}

/** Копия экзамена от коммита base (первый родитель коммита слияния задачи) на своей ветке. */
export async function addExamWorktree(repo: string, examId: number, id: string, base: string): Promise<string> {
  const wt = examWorktree(repo, examId, id);
  const br = examBranch(examId, id);
  fs.mkdirSync(worktreeBase(repo), { recursive: true });
  // остаток прошлого сбоя: копия и ветка с тем же именем мешают add
  if (fs.existsSync(wt)) await git(repo, ["worktree", "remove", "--force", wt]);
  if (await branchExists(repo, br)) await git(repo, ["branch", "-D", br]);
  const r = await git(repo, ["worktree", "add", "-b", br, wt, base]);
  if (r.code !== 0 || !fs.existsSync(wt)) throw new Error(`не удалось создать копию экзамена ${wt}: ${r.stderr.trim()}`);
  return wt;
}

/** Убирает копию экзамена и её ветку; ничего не вливается. Повторный вызов безопасен. */
export async function removeExamWorktree(repo: string, examId: number, id: string): Promise<void> {
  const wt = examWorktree(repo, examId, id);
  assertWorktreeGitFile(wt);
  await git(repo, ["worktree", "remove", "--force", wt]);
  if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
  await git(repo, ["worktree", "prune"]);
  const br = examBranch(examId, id);
  if (await branchExists(repo, br)) await git(repo, ["branch", "-D", br]);
}
