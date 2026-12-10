import { execFile } from "node:child_process";

/**
 * Чтение памяти процессов macOS: ps (дерево, RSS) и top -l 1 -stats pid,mem (footprint).
 * Без shell; в выводе остаются только pid, родитель, группа, время старта, RSS и короткое имя
 * (basename исполняемого файла): аргументы и полные пути чужих процессов не покидают этот файл.
 *
 * Идея разбора вывода top по мотивам orca (src/main/memory/darwin-process-footprint.ts), см. THIRD_PARTY_NOTICES.md.
 */

export interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** Время старта как строка ps (lstart): пара pid+start отличает процесс от потомка, занявшего тот же pid. */
  start: string;
  rssBytes: number;
  name: string;
}

export interface ExecOptions {
  timeoutMs: number;
  maxBuffer: number;
  signal?: AbortSignal | undefined;
}

/** Запуск команды без shell; ошибка — отказ промиса. Подменяется в тестах. */
export type Exec = (file: string, args: string[], opts: ExecOptions) => Promise<string>;

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

export const execFileText: Exec = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\d+)\s+(.+?)\s*$/;

/** Короткое безопасное имя: последний сегмент пути, без управляющих символов, не длиннее 120. */
export function shortName(comm: string): string {
  const base = comm.trim().split("/").filter(Boolean).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (clean || "process").slice(0, 120);
}

/** Разбор `ps -axo pid=,ppid=,pgid=,lstart=,rss=,comm=`. Битые строки пропускаются. */
export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = PS_LINE.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!(pid > 0)) continue;
    rows.push({
      pid,
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      start: m[4]!.replace(/\s+/g, " "),
      rssBytes: Number(m[5]) * 1024,
      name: shortName(m[6]!),
    });
  }
  return rows;
}

const UNIT: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** Разбор `top -l 1 -stats pid,mem`: «123 45M», «77 1G+», «9 512K-», «5 0B». pid → байты. */
export function parseTopFootprints(text: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMGT])?[+-]?\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const bytes = Math.round(Number(m[2]) * UNIT[m[3] ?? "B"]!);
    if (pid > 0 && Number.isFinite(bytes)) out.set(pid, bytes);
  }
  return out;
}

export function readPs(exec: Exec, opts: ExecOptions): Promise<PsRow[]> {
  return exec("ps", ["-axo", "pid=,ppid=,pgid=,lstart=,rss=,comm="], opts).then((text) => {
    const rows = parsePs(text);
    if (rows.length === 0) throw new Error("ps: пустой вывод");
    return rows;
  });
}

export function readDarwinFootprints(exec: Exec, opts: ExecOptions): Promise<Map<number, number>> {
  return exec("top", ["-l", "1", "-stats", "pid,mem"], opts).then((text) => {
    const map = parseTopFootprints(text);
    if (map.size === 0) throw new Error("top: нет данных");
    return map;
  });
}
