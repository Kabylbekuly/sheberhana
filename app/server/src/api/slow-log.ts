import type { FastifyInstance } from "fastify";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { Runner } from "@sheberhana/shared";
import { addStall } from "../db/stall-journal.ts";
import { STALL_MIN_MS } from "../look-around/rules.ts";
import { checkSlotStats } from "../runner/check-slots.ts";
import { attachRouteTracking } from "../stall/probe.ts";
import { buildSnapshot, explainCause } from "../stall/snapshot.ts";

// Медленные ответы и остановки сервиса — в журнал службы, `sheberhana logs` (журнал помех № 15). Сервис однопоточный:
// пока один ответ считается синхронно, не отвечает никто. Пишется ответ дольше секунды — шаблоном маршрута, а не
// адресом (в адресе бывает ?token=), — и раз в минуту самая долгая остановка цикла событий, если она дольше секунды.

export interface SlowLogOptions {
  log?: (line: string) => void;
  /** С какой длительности писать, мс. */
  slowMs?: number;
  /** Как часто сверять остановки цикла событий, мс. */
  everyMs?: number;
  /** База для журнала остановок; без неё снимки не пишутся. */
  db?: DatabaseSync;
  /** Исполнители для снимка. */
  runners?: () => Runner[];
  /** С какой длительности остановки писать случай в журнал, мс (по умолчанию STALL_MIN_MS). */
  journalMs?: number;
}

/** Долгие по природе: живое соединение событий (WebSocket) и потоки text/event-stream. */
const LONG_LIVED = new Set(["/api/events"]);

/** Остановки цикла событий за последние сутки (для «Осмотра»: правило «служба долго отвечает»). */
export interface ServiceStall {
  /** Когда записана, мс эпохи. */
  at: number;
  ms: number;
}

const STALLS_KEEP_MS = 24 * 3600_000;
const STALLS_MAX = 500;
const stalls: ServiceStall[] = [];

/** Запомнить остановку «сервис стоял N мс». */
export function noteStall(ms: number, at: number = Date.now()): void {
  stalls.push({ at, ms: Math.round(ms) });
  while (stalls.length > STALLS_MAX || (stalls.length > 0 && stalls[0]!.at < at - STALLS_KEEP_MS)) stalls.shift();
}

/** Остановки не старше `sinceMs` назад (копия). */
export function recentStalls(sinceMs: number = STALLS_KEEP_MS, now: number = Date.now()): ServiceStall[] {
  return stalls.filter((s) => s.at >= now - sinceMs);
}

/** Для тестов: забыть остановки. */
export function clearStalls(): void {
  stalls.length = 0;
}

export function registerSlowLog(app: FastifyInstance, opts: SlowLogOptions = {}): void {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const slowMs = opts.slowMs ?? 1000;
  const journalMs = opts.journalMs ?? STALL_MIN_MS;
  const db = opts.db;
  if (db) attachRouteTracking(app);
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
    if (max >= slowMs) noteStall(max);
    if (max >= slowMs) log(`сервис стоял ${Math.round(max)} мс: синхронная работа или нехватка памяти машины держали все ответы`);
    if (db && max >= journalMs) {
      try {
        const now = Date.now();
        const snapshot = buildSnapshot({ now, runners: opts.runners ?? (() => []), checks: () => checkSlotStats() });
        addStall(db, { at: now, ms: max, snapshot, cause: explainCause(snapshot) });
      } catch (err) {
        log(`журнал остановок: не записан случай — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, opts.everyMs ?? 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    delay.disable();
  });
}
