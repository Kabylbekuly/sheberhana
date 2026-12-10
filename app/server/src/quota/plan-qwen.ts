import { execFile } from "node:child_process";

/**
 * Состояние подписки qwen. Процента лимита qwen не отдаёт: `/usage` работает только в интерактивном режиме, в журналах
 * сессий (~/.qwen/projects) лимитов нет. Зато `qwen --list-models` за секунду, без модели и расхода, показывает, жив
 * ли вход: без входа в подписку он печатает «no models available» — тогда исполнитель на qwen падает с «Unknown model».
 */

export type RunQwenModels = () => Promise<string>;

const EXEC_TIMEOUT_MS = 20_000;

export interface QwenState {
  /** false — вход в подписку слетел (моделей нет). */
  signedIn: boolean;
  /** Сколько моделей доступно; при выходе — 0. */
  models: number;
}

/** Разбор вывода `qwen --list-models`: пустой список или «no models available» — входа нет. */
export function parseQwenModels(text: string): QwenState {
  if (/no models available/i.test(text)) return { signedIn: false, models: 0 };
  const models = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^(warning|available models|models?:?$|models?\s{2,})/i.test(l)).length;
  return { signedIn: models > 0, models };
}

/** Запуск `qwen --list-models`. */
export function execQwenModels(bin = "qwen"): RunQwenModels {
  return () =>
    new Promise((resolve, reject) => {
      execFile(bin, ["--list-models"], { timeout: EXEC_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") reject(new Error("qwen не установлен"));
          else reject(new Error(`qwen --list-models: ${String(stderr).trim().split("\n")[0]?.slice(0, 200) || err.message.split("\n")[0]}`));
        } else resolve(`${String(stdout)}\n${String(stderr)}`);
      });
    });
}
