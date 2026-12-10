import { execFile } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import type { Board } from "../core/board.ts";
import { nowSecond } from "../core/time.ts";
import { listProjects } from "../db/projects.ts";
import { finishRun, unfinishedRunPids } from "../db/runs.ts";

// Восстановление после падения сервиса (kill -9, падение Node, перезагрузка).
// Процессы движков стартуют в своей группе (detached), поэтому пережили сервис: их снимаем по pid из записи запуска.
// Исполнители прошлого процесса в памяти пропали — их задачи возвращаем доской (board.reap): work → new, review → без проверяющего.

/** Статус запуска, который не довёл исполнитель до конца из-за падения сервиса. */
export const INTERRUPTED = "interrupted";

/** Сколько ждать после SIGTERM до SIGKILL. */
const KILL_AFTER_MS = 3000;
const POLL_MS = 50;

/** Имя исполняемого файла движка в строке процесса: по нему узнаём, что pid всё ещё наш, а не переиспользованный. */
const ENGINE_BIN: Record<string, string> = { claude: "claude", codex: "codex", antigravity: "agy", qwen: "qwen" };

export interface RestartDeps {
  db: DatabaseSync;
  board: Board;
  /** Послать сигнал группе процессов (pid группы положительный). По умолчанию — process.kill(-pid). */
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  /** Жива ли группа процессов. По умолчанию — process.kill(-pid, 0). */
  isAlive?: (pid: number) => boolean;
  /** Ведущий процесс группы — движок запуска? По умолчанию — смотрим командную строку через ps. */
  ownedByEngine?: (pid: number, engine: string) => boolean | Promise<boolean>;
  /** Сколько ждать после SIGTERM до SIGKILL, мс. */
  waitMs?: number;
  now?: () => Date;
}

export interface RestartReport {
  /** pid групп, которым послан сигнал. */
  killed: number[];
  /** id запусков, помеченных прерванными. */
  interrupted: number[];
  /** id задач, возвращённых доской (в new или с освобождённой проверкой). */
  released: string[];
}

function defaultKill(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    /* группы уже нет */
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    // EPERM — группа есть, но чужая: считаем живой, трогать её не станем без нужной проверки
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function defaultOwnedByEngine(pid: number, engine: string): Promise<boolean> {
  const bin = ENGINE_BIN[engine];
  if (!bin) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("ps", ["-o", "command=", "-p", String(pid)], (err, stdout) => {
      if (err) return resolve(false);
      const tokens = String(stdout).trim().split(/\s+/);
      resolve(tokens.some((t) => t === bin || t.endsWith(`/${bin}`)));
    });
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Вызывается при старте сервиса, до приёма запросов: пока исполнителей в памяти нет, всё, что «в работе» или «на проверке»,
 * принадлежит прошлому процессу. Порядок: снять процессы незавершённых запусков, пометить запуски прерванными, вернуть задачи.
 */
export async function recoverAfterRestart(deps: RestartDeps): Promise<RestartReport> {
  const { db, board } = deps;
  const kill = deps.kill ?? defaultKill;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const owned = deps.ownedByEngine ?? defaultOwnedByEngine;
  const waitMs = deps.waitMs ?? KILL_AFTER_MS;
  const now = deps.now ?? (() => new Date());
  const report: RestartReport = { killed: [], interrupted: [], released: [] };

  for (const run of unfinishedRunPids(db)) {
    if (run.pid !== null && isAlive(run.pid) && (await owned(run.pid, run.engine))) {
      // остановленная по памяти группа (SIGSTOP) не получит SIGTERM, пока её не разморозить
      kill(run.pid, "SIGCONT");
      kill(run.pid, "SIGTERM");
      const deadline = Date.now() + waitMs;
      while (isAlive(run.pid) && Date.now() < deadline) await sleep(POLL_MS);
      if (isAlive(run.pid)) kill(run.pid, "SIGKILL");
      report.killed.push(run.pid);
    }
    const started = Date.parse(run.started.replace(" ", "T"));
    const seconds = Number.isFinite(started) ? Math.max(0, Math.round((now().getTime() - started) / 1000)) : 0;
    finishRun(db, run.id, { finished: nowSecond(now()), status: INTERRUPTED, exit_code: null, seconds });
    report.interrupted.push(run.id);
  }

  for (const project of listProjects(db)) {
    const ids = board.reap(project.id, (agent) => `сервис перезапущен, исполнитель ${agent || "не указан"} пропал`);
    report.released.push(...ids);
  }
  return report;
}
