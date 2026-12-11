import { execFile } from "node:child_process";

// Обновление CLI движка. Команду берёт вызывающий только из cli-requirements.json (update_command): пользовательский
// ввод в неё не попадает. Занятый движок не обновляется; второй вызов, пока идёт первый, отказывает.

/** Окружение без токенов и SHEBERHANA_* (не из codex.ts: тот тянет модуль с top-level await, а api/ грузится через require). */
function cleanEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith("SHEBERHANA_") || /TOKEN/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

export const UPDATE_TIMEOUT_MS = 10 * 60_000;
const TAIL_LINES = 20;

export interface CliRunResult {
  ok: boolean;
  /** Объединённый вывод (stdout + stderr). */
  output: string;
}

export type CliRun = (command: string, timeoutMs: number) => Promise<CliRunResult>;

export interface CliUpdateResult {
  ok: boolean;
  message: string;
}

const running = new Set<string>();

export function cliUpdateRunning(engine: string): boolean {
  return running.has(engine);
}

/** Хвост вывода: последние строки, без пустых. */
export function outputTail(text: string, lines = TAIL_LINES): string {
  return text.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-lines).join("\n");
}

/** Запуск команды через оболочку без токенов окружения; ошибка и таймаут — ok:false с выводом. */
export const runShell: CliRun = (command, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      "/bin/sh",
      ["-c", command],
      { env: cleanEnv(process.env), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const output = `${String(stdout)}\n${String(stderr)}`;
        if (err) {
          const why = err.killed ? `таймаут ${Math.round(timeoutMs / 1000)} с` : err.message;
          resolve({ ok: false, output: `${output}\n${why}` });
          return;
        }
        resolve({ ok: true, output });
      },
    );
  });

export async function updateCli(
  engine: string,
  opts: { command: string | null; busy: boolean; run?: CliRun; timeoutMs?: number },
): Promise<CliUpdateResult> {
  if (opts.command === null) return { ok: false, message: `для движка ${engine} команда обновления не задана` };
  if (opts.busy) return { ok: false, message: `на движке ${engine} есть запущенные агенты: обновление отложено` };
  if (running.has(engine)) return { ok: false, message: `обновление движка ${engine} уже идёт` };
  running.add(engine);
  try {
    const r = await (opts.run ?? runShell)(opts.command, opts.timeoutMs ?? UPDATE_TIMEOUT_MS);
    const tail = outputTail(r.output);
    return { ok: r.ok, message: r.ok ? tail || "готово" : `обновление не удалось${tail ? `:\n${tail}` : ""}` };
  } catch (e) {
    return { ok: false, message: `обновление не удалось: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    running.delete(engine);
  }
}
