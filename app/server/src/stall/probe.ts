import type { DatabaseSync } from "node:sqlite";
import { STALL_QUERIES_KEEP, type StallSnapshot } from "@sheberhana/shared";

/** Сколько завершённых запросов HTTP помним. */
export const STALL_HANDLERS_KEEP = 30;
/** Наибольшая длина текста SQL в учёте. */
export const STALL_SQL_MAX = 200;

type ActiveRequest = StallSnapshot["active_requests"][number];
type RecentHandler = StallSnapshot["recent_handlers"][number];
type RecentQuery = StallSnapshot["queries"][number];

function pushRing<T>(ring: T[], item: T, keep: number): void {
  ring.push(item);
  if (ring.length > keep) ring.splice(0, ring.length - keep);
}

/** Текст SQL без лишних пробелов, не длиннее STALL_SQL_MAX. Значений параметров в нём нет: учитывается только текст запроса. */
export function normalizeSql(sql: string): string {
  const flat = sql.replace(/\s+/g, " ").trim();
  return flat.length > STALL_SQL_MAX ? flat.slice(0, STALL_SQL_MAX) : flat;
}

/** Память пробы: активные запросы, кольца завершённых запросов HTTP и запросов SQLite (старые первыми). */
export interface StallProbe {
  startRequest(id: string, method: string, route: string, nowMs?: number): void;
  finishRequest(id: string): void;
  recordQuery(sql: string, ms: number, at: number): void;
  activeRequests(now: number): ActiveRequest[];
  recentHandlers(): RecentHandler[];
  queries(): RecentQuery[];
  reset(): void;
}

export function createStallProbe(): StallProbe {
  const active = new Map<string, { method: string; route: string; startedAt: number; t0: number }>();
  const handlers: RecentHandler[] = [];
  const queries: RecentQuery[] = [];
  return {
    startRequest(id, method, route, nowMs = Date.now()) {
      active.set(id, { method, route, startedAt: nowMs, t0: performance.now() });
    },
    finishRequest(id) {
      const a = active.get(id);
      if (!a) return;
      active.delete(id);
      pushRing(handlers, { method: a.method, route: a.route, ms: Math.max(0, performance.now() - a.t0) }, STALL_HANDLERS_KEEP);
    },
    recordQuery(sql, ms, at) {
      pushRing(queries, { sql: normalizeSql(sql), ms: Math.max(0, ms), at: Math.max(0, Math.trunc(at)) }, STALL_QUERIES_KEEP);
    },
    activeRequests(now) {
      return [...active.values()].map((a) => ({
        method: a.method,
        route: a.route,
        running_ms: Math.max(0, now - a.startedAt),
      }));
    },
    recentHandlers: () => handlers.map((h) => ({ ...h })),
    queries: () => queries.map((q) => ({ ...q })),
    reset() {
      active.clear();
      handlers.length = 0;
      queries.length = 0;
    },
  };
}

/** Общая проба службы: её читает buildSnapshot, в неё пишут attachRouteTracking и traceDb. */
export const stallProbe: StallProbe = createStallProbe();

interface HookApp {
  addHook(name: "onRequest", fn: (req: any, reply: any) => Promise<void> | void): unknown;
  addHook(name: "onResponse", fn: (req: any, reply: any) => Promise<void> | void): unknown;
}

const NO_ROUTE = "(маршрут не найден)";

/** Хуки Fastify: в учёт идёт шаблон маршрута (routeOptions.url), а не адрес с ?token=. */
export function attachRouteTracking(app: HookApp, probe: StallProbe = stallProbe): void {
  app.addHook("onRequest", async (req, reply) => {
    const id = String(req.id);
    probe.startRequest(id, String(req.method), (req.routeOptions?.url as string | undefined) ?? NO_ROUTE);
    // Обрыв соединения без onResponse тоже снимает запрос из активных.
    reply.raw?.once?.("close", () => probe.finishRequest(id));
  });
  app.addHook("onResponse", async (req) => {
    probe.finishRequest(String(req.id));
  });
}

const traced = new WeakSet<object>();

type AnyFn = (...args: any[]) => any;

function timed<T>(probe: StallProbe, sql: string, fn: () => T): T {
  const at = Date.now();
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    probe.recordQuery(sql, performance.now() - t0, at);
  }
}

/** Оборачивает prepare и exec: время run/get/all и exec в кольце. Результаты не меняются; повторный вызов для той же базы ничего не удваивает. */
export function traceDb<T extends DatabaseSync>(db: T, probe: StallProbe = stallProbe): T {
  if (traced.has(db)) return db;
  traced.add(db);
  const prepare = db.prepare.bind(db) as AnyFn;
  const exec = db.exec.bind(db) as AnyFn;
  (db as any).prepare = (sql: string, ...rest: unknown[]) => {
    const stmt = prepare(sql, ...rest);
    for (const name of ["run", "get", "all"] as const) {
      const orig = (stmt[name] as AnyFn).bind(stmt);
      stmt[name] = (...args: unknown[]) => timed(probe, sql, () => orig(...args));
    }
    return stmt;
  };
  (db as any).exec = (sql: string) => timed(probe, sql, () => exec(sql));
  return db;
}
