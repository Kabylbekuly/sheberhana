import type { Runner, StallSnapshot } from "@sheberhana/shared";
import { stallProbe, type StallProbe } from "./probe.ts";

export interface BuildSnapshotInput {
  /** Мс эпохи. */
  now: number;
  /** Исполнители или функция, которая их отдаёт. */
  runners: Runner[] | (() => Runner[]);
  /** Результат checkSlotStats() или функция, которая его отдаёт. */
  checks: StallSnapshot["checks"] | (() => StallSnapshot["checks"]);
  probe?: StallProbe;
}

/** Снимок остановки по схеме StallSnapshot: что шло в службе в этот момент. */
export function buildSnapshot({ now, runners, checks, probe = stallProbe }: BuildSnapshotInput): StallSnapshot {
  const c = typeof checks === "function" ? checks() : checks;
  const rs = typeof runners === "function" ? runners() : runners;
  const lane = (l: { running: number; waiting: number; limit: number }) => ({
    running: l.running,
    waiting: l.waiting,
    limit: l.limit,
  });
  return {
    active_requests: probe.activeRequests(now),
    recent_handlers: probe.recentHandlers(),
    queries: probe.queries(),
    checks: { full: lane(c.full), fast: lane(c.fast) },
    runners: rs.map((r) => ({
      project_id: r.project_id,
      name: r.name,
      task_id: r.task_id,
      idle: r.idle,
    })),
  };
}

/** Одна фраза: самый долгий активный маршрут или самый долгий запрос SQLite — что больше. */
export function explainCause(snapshot: StallSnapshot): string {
  let route: { method: string; route: string; ms: number } | null = null;
  for (const a of snapshot.active_requests) {
    if (!route || a.running_ms > route.ms) route = { method: a.method, route: a.route, ms: a.running_ms };
  }
  let query: { sql: string; ms: number } | null = null;
  for (const q of snapshot.queries) {
    if (!query || q.ms > query.ms) query = q;
  }
  if (!route && !query) return "причина не установлена";
  if (route && (!query || route.ms >= query.ms)) {
    return `Дольше всего шёл маршрут ${route.method} ${route.route} — ${Math.round(route.ms)} мс`;
  }
  return `Дольше всего шёл запрос к базе «${query!.sql}» — ${Math.round(query!.ms)} мс`;
}
