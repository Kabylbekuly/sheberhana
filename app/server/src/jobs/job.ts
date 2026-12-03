import type { DatabaseSync } from "node:sqlite";

/** Что main.ts даёт фоновому процессу. */
export interface JobContext {
  db: DatabaseSync;
  /** Папка SHEBERHANA_HOME. */
  home: string;
  /** Записать сбой процесса в лог сервиса (и в stderr, если лог выключен). */
  logError: (message: string, err: unknown) => void;
}

export interface JobHandle {
  stop(): void;
}

/**
 * Фоновый процесс: файл `jobs/<имя>.ts` с экспортом `start(ctx)`, который возвращает `{ stop() }`.
 * main.ts запускает все файлы папки сам (имя файла — имя процесса); новый процесс = новый файл.
 */
export interface JobModule {
  start(ctx: JobContext): JobHandle;
}

/** Повторять `tick` раз в `ms` (сразу первый раз); таймер не держит процесс. */
export function every(ms: number, tick: () => void): JobHandle {
  tick();
  const timer = setInterval(tick, ms);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
