import type { FastifyInstance } from "fastify";
import { PROCESS_MEMORY_PERIOD_MS, effectiveSnapshotState } from "@sheberhana/shared";
import type { ProcessMemorySnapshot } from "@sheberhana/shared";
import { startCollector } from "../memory/collector.ts";
import type { CollectorOptions } from "../memory/collector.ts";
import { readSnapshot } from "../memory/runtime.ts";
import type { ApiContext } from "./context.ts";

// Общий снимок памяти процессов машины (GET /api/engines/process-memory). Маршрут отдаёт кеш и не ждёт команд ОС:
// сбор идёт в фоне одним сборщиком на сервис (memory/collector.ts). Путь под /api/engines закрыт для телефона
// (PHONE_READ_DENY в token.ts), в списке людей (auth/permissions.ts) его нет — читает только владелец; ограничения не расширяются.

/** Подключение из папки api/ (app.ts). Под `node --test` сборщик не стартует: тесты не гоняют ps/top на каждый buildApp. */
export function register(app: FastifyInstance, _ctx: ApiContext): void {
  registerProcessMemory(app, process.env.NODE_TEST_CONTEXT ? { collect: false } : {});
}

export function registerProcessMemory(
  app: FastifyInstance,
  opts: { collect?: boolean; collector?: CollectorOptions; now?: () => number } = {},
): void {
  const now = opts.now ?? Date.now;
  if (opts.collect !== false) {
    const c = startCollector({ periodMs: PROCESS_MEMORY_PERIOD_MS, ...opts.collector });
    void c.runNow();
    app.addHook("onClose", async () => c.stop());
  }

  app.get("/api/engines/process-memory", async (): Promise<ProcessMemorySnapshot> => {
    const s = readSnapshot();
    return { ...s, state: effectiveSnapshotState(s, now()) };
  });
}
