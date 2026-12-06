import type { FastifyInstance } from "fastify";
import { monitorEventLoopDelay } from "node:perf_hooks";

// Медленные ответы и остановки сервиса — в журнал службы, `sheberhana logs` (журнал помех № 15). Сервис однопоточный:
// пока один ответ считается синхронно, не отвечает никто. Пишется ответ дольше секунды — шаблоном маршрута, а не
// адресом (в адресе бывает ?token=), — и раз в минуту самая долгая остановка цикла событий, если она дольше секунды.

export interface SlowLogOptions {
  log?: (line: string) => void;
  /** С какой длительности писать, мс. */
  slowMs?: number;
  /** Как часто сверять остановки цикла событий, мс. */
  everyMs?: number;
}

/** Долгие по природе: живое соединение событий (WebSocket) и потоки text/event-stream. */
const LONG_LIVED = new Set(["/api/events"]);

export function registerSlowLog(app: FastifyInstance, opts: SlowLogOptions = {}): void {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const slowMs = opts.slowMs ?? 1000;
  app.addHook("onResponse", async (req, reply) => {
    const ms = reply.elapsedTime;
    const route = req.routeOptions?.url;
    if (ms < slowMs || route === undefined || LONG_LIVED.has(route)) return;
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/event-stream")) return;
    log(`медленный ответ: ${req.method} ${route} — ${Math.round(ms)} мс (код ${reply.statusCode})`);
  });

  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const timer = setInterval(() => {
    const max = delay.max / 1e6;
    delay.reset();
    if (max >= slowMs) log(`сервис стоял ${Math.round(max)} мс: синхронная работа или нехватка памяти машины держали все ответы`);
  }, opts.everyMs ?? 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    delay.disable();
  });
}
