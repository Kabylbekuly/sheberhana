import { execFile, execFileSync, spawn } from "node:child_process";
import { checkWorktreeGitFile } from "./worktree-check.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** команду погасил предел timeoutMs */
  timedOut?: boolean;
  /** команду погасила отмена signal */
  aborted?: boolean;
}

export interface RunOpts {
  env?: NodeJS.ProcessEnv;
  /** Предел по времени: по нему гасится всё дерево процессов команды. */
  timeoutMs?: number;
  /** Отмена: гасит всё дерево процессов команды. */
  signal?: AbortSignal;
}

/** Сколько ждать после SIGTERM группе процессов, прежде чем добить SIGKILL. */
export const KILL_GRACE_MS = 3000;
const MAX_BUFFER = 64 * 1024 * 1024;

export function run(file: string, args: string[], cwd: string, opts: RunOpts = {}): Promise<ExecResult> {
  const env = opts.env ? { ...process.env, ...opts.env } : process.env;
  if (opts.timeoutMs === undefined && !opts.signal) return runPlain(file, args, cwd, env);
  return runGroup(file, args, cwd, env, opts);
}

function runPlain(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, maxBuffer: MAX_BUFFER, encoding: "utf8" }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      const e = err as NodeJS.ErrnoException;
      const code = typeof e.code === "number" ? e.code : 1;
      resolve({ code, stdout: stdout ?? "", stderr: stderr || e.message });
    });
  });
}

/**
 * Запуск в своей группе процессов: предел и отмена гасят не только сам процесс, но и его потомков
 * (bash → npm → …). execFile с timeout убивал только bash, внуки оставались жить.
 */
function runGroup(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, opts: RunOpts): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let fallback: NodeJS.Timeout | undefined;

    const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const groupKill = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* группы уже нет */
      }
    };
    const kill = () => {
      if (killTimer) return;
      groupKill("SIGTERM");
      killTimer = setTimeout(() => groupKill("SIGKILL"), KILL_GRACE_MS);
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const finish = (code: number, errText = "") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallback) clearTimeout(fallback);
      opts.signal?.removeEventListener("abort", onAbort);
      // группу добиваем и после выхода самого процесса: потомки могли пережить SIGTERM
      if (killTimer) {
        clearTimeout(killTimer);
        groupKill("SIGKILL");
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      const out: ExecResult = { code, stdout, stderr: stderr || errText };
      if (timedOut) out.timedOut = true;
      if (aborted) out.aborted = true;
      resolve(out);
    };

    const take = (cur: string, chunk: Buffer) => {
      const next = cur + chunk.toString("utf8");
      return next.length > MAX_BUFFER ? next.slice(-MAX_BUFFER) : next;
    };
    child.stdout?.on("data", (c: Buffer) => (stdout = take(stdout, c)));
    child.stderr?.on("data", (c: Buffer) => (stderr = take(stderr, c)));
    child.on("error", (e) => finish(1, e.message));
    child.on("close", (code) => finish(code ?? 1));
    // процесс вышел, а поток держит открытым кто-то из потомков: после гашения не ждём его вечно
    child.on("exit", (code) => {
      if (killTimer) fallback = setTimeout(() => finish(code ?? 1), KILL_GRACE_MS + 1000);
    });

    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

// Git сервиса не исполняет то, что агент мог подложить в репозиторий (SPR-62-SERVER-GIT_HARDEN):
// хуки — путь под /dev/null (там никто не создаст файл, в отличие от папки во временных), fsmonitor выключен,
// у diff/show/log — без внешнего diff и textconv. Ключи -c git передаёт и вложенным git (GIT_CONFIG_PARAMETERS).
export const GIT_SAFE_CONFIG: readonly string[] = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const NO_EXT_DIFF = new Set(["diff", "show", "log"]);
/** Переменные окружения сервиса, которые перенаправили бы git в чужой репозиторий или настройку. */
const ENV_DROP = /^GIT_(DIR|WORK_TREE|CONFIG(_.*)?)$/;

/** Аргументы git с защитными ключами. */
export function safeGitArgs(args: string[]): string[] {
  const [cmd, ...rest] = args;
  if (cmd !== undefined && NO_EXT_DIFF.has(cmd)) return [...GIT_SAFE_CONFIG, cmd, "--no-ext-diff", "--no-textconv", ...rest];
  return [...GIT_SAFE_CONFIG, ...args];
}

/** Окружение git: унаследованное от сервиса без GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_*; явно переданное — как есть. */
export function safeGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!ENV_DROP.test(k)) env[k] = v;
  return extra ? { ...env, ...extra } : env;
}

/**
 * Проверка перед опасной операцией (worktree add, fetch, push): сторож настройки репозитория (git/guard.ts).
 * Ставит api/git-guard.ts при подключении — у него база сервиса; без сторожа операции идут как раньше.
 * Возвращает текст отказа или null.
 */
export type GitPreflight = (repo: string, dir: string) => Promise<string | null>;
let preflight: GitPreflight | null = null;
const GUARDED = (args: string[]): boolean =>
  args[0] === "push" || args[0] === "fetch" || (args[0] === "worktree" && args[1] === "add");

/** Ставит сторож; возвращает снятие (вернёт прежний). */
export function setGitPreflight(fn: GitPreflight | null): () => void {
  const prev = preflight;
  preflight = fn;
  return () => {
    if (preflight === fn) preflight = prev;
  };
}

/** Сторож настройки для repo (папка проекта) и dir (где пойдёт операция); без сторожа — null. */
export function gitPreflight(repo: string, dir: string = repo): Promise<string | null> {
  return preflight ? preflight(repo, dir) : Promise.resolve(null);
}

const refused = (stderr: string): ExecResult => ({ code: 128, stdout: "", stderr });

export async function git(cwd: string, args: string[], opts?: RunOpts): Promise<ExecResult> {
  const bad = checkWorktreeGitFile(cwd);
  if (bad !== null) return refused(bad);
  if (GUARDED(args)) {
    const deny = await gitPreflight(cwd);
    if (deny !== null) return refused(deny);
  }
  const o = opts ?? {};
  const env = safeGitEnv(o.env);
  // не run(): тот добавляет process.env обратно, вместе с выброшенными GIT_DIR и GIT_CONFIG_*
  if (o.timeoutMs === undefined && !o.signal) return runPlain("git", safeGitArgs(args), cwd, env);
  return runGroup("git", safeGitArgs(args), cwd, env, o);
}

/** Синхронный git с теми же ключами и проверкой копии (для мест без async); ошибка или отказ — null. */
export function gitSync(cwd: string, args: string[], timeoutMs = 5000): string | null {
  try {
    if (checkWorktreeGitFile(cwd) !== null) return null;
    return execFileSync("git", safeGitArgs(args), {
      cwd,
      env: safeGitEnv(),
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

export async function gitOk(cwd: string, args: string[]): Promise<ExecResult> {
  // отказ проверки копии или сторожа — тем же текстом, что вернул git()
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "git " + args.join(" ") + ": код " + r.code);
  return r;
}

export function sh(cwd: string, command: string, opts?: RunOpts): Promise<ExecResult> {
  return run("bash", ["-c", command], cwd, opts);
}
