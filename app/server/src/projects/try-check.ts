import type { TryCheckResult } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { runCheck } from "../runner/check.ts";

/** Пробный запуск команды check в папке репозитория: ничего не меняет в базе. */
export async function tryCheck(
  dir: string,
  command: string,
  opts: { timeoutSec?: number; lines?: number } = {},
): Promise<TryCheckResult> {
  if (!command || command.trim() === "") throw new BoardError("bad_request", "Команда check пуста");
  const timeoutSec = opts.timeoutSec ?? 120;
  let code: number | null = null;
  let timedOut = false;
  const started = Date.now();
  const r = await runCheck(dir, command, {
    timeoutMs: timeoutSec * 1000,
    lines: opts.lines ?? 60,
    onExit: (info) => {
      code = info.code;
      timedOut = info.timedOut;
    },
  });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  return { ok: r.ok, code, timed_out: timedOut, seconds, output: r.output };
}
