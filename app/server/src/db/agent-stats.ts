import type { DatabaseSync } from "node:sqlite";
import { AgentStatsSchema } from "@sheberhana/shared";
import type { AgentAreaCostRow, AgentState, AgentStats, AgentStatsRow, UsagePeriod } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { addDays, parseSecond, weekBounds } from "../quota/compute.ts";
import type { Bounds } from "../quota/compute.ts";
import { WEEK_HOURS, snapshotBounds } from "../quota/percent.ts";
import { engineLimit, latestWindowSnapshot } from "./quota.ts";

const NOT_CLOSED = "завершился, не закрыв задачу";

/** Границы периода для движка — те же, что у сводки расхода (текущая или прошлая неделя лимита). */
function bounds(db: DatabaseSync, engine: string, period: UsagePeriod, now: Date): Bounds | null {
  if (period === "all") return null;
  const snap = latestWindowSnapshot(db, engine, "seven_day", nowSecond(now));
  const cur = snap ? snapshotBounds(snap.resets_at, WEEK_HOURS) : weekBounds(now, engineLimit(db, engine).week_start);
  if (period === "week") return cur;
  return { since: nowSecond(addDays(parseSecond(cur.since), -7)), resets_at: cur.since };
}

function sortRows(map: Map<string, AgentStatsRow>): AgentStatsRow[] {
  return [...map.values()].sort((a, b) => b.work_s + b.wait_s + b.idle_s - (a.work_s + a.wait_s + a.idle_s) || (a.key < b.key ? -1 : 1));
}

/**
 * Сводка за период: секунды работы/ожидания/простоя по агенту и движку (по переходам состояния запуска),
 * доля задач без возврата и средняя стоимость задачи по области.
 */
export function agentStats(db: DatabaseSync, period: UsagePeriod, projectId?: number, now: Date = new Date()): AgentStats {
  const pf = projectId === undefined ? "" : "WHERE r.project_id = ?";
  const pp = projectId === undefined ? [] : [projectId];
  const runs = db
    .prepare(
      `SELECT r.id AS id, r.project_id AS project_id, r.task_id AS task_id, r.agent AS agent, r.engine AS engine,
         r.started AS started, r.finished AS finished, COALESCE(u.cost_usd, 0) AS cost
       FROM runs r LEFT JOIN usage u ON u.run_id = r.id ${pf} ORDER BY r.id`,
    )
    .all(...pp);
  const trans = db.prepare("SELECT state, at FROM agent_transitions WHERE run_id = ? ORDER BY id");
  const nowStr = nowSecond(now);
  const byAgent = new Map<string, AgentStatsRow>();
  const byEngine = new Map<string, AgentStatsRow>();
  const bcache = new Map<string, Bounds | null>();
  const taskCost = new Map<string, number>();

  for (const r of runs) {
    const engine = String(r.engine);
    if (!bcache.has(engine)) bcache.set(engine, bounds(db, engine, period, now));
    const b = bcache.get(engine);
    const started = String(r.started);
    if (b && (started < b.since || started >= b.resets_at)) continue;

    if (r.task_id !== null) {
      const k = `${r.project_id}\u0000${r.task_id}`;
      taskCost.set(k, (taskCost.get(k) ?? 0) + Number(r.cost));
    }

    const ts = trans.all(Number(r.id)) as { state: AgentState; at: string }[];
    if (ts.length === 0) continue;
    const end = r.finished === null ? nowStr : String(r.finished);
    const secs = { work_s: 0, wait_s: 0, idle_s: 0 };
    ts.forEach((t, i) => {
      const to = i + 1 < ts.length ? ts[i + 1]!.at : end;
      const d = Math.max(0, Math.round((parseSecond(to).getTime() - parseSecond(t.at).getTime()) / 1000));
      if (t.state === "working") secs.work_s += d;
      else if (t.state === "finished") secs.idle_s += d;
      else secs.wait_s += d;
    });
    for (const [map, key] of [[byAgent, String(r.agent)], [byEngine, engine]] as const) {
      const row = map.get(key) ?? { key, work_s: 0, wait_s: 0, idle_s: 0, runs: 0 };
      row.work_s += secs.work_s;
      row.wait_s += secs.wait_s;
      row.idle_s += secs.idle_s;
      row.runs += 1;
      map.set(key, row);
    }
  }

  // области: задачи, у которых в периоде был запуск
  const tf = projectId === undefined ? "" : "AND t.project_id = ?";
  const taskRows = db
    .prepare(
      `SELECT t.project_id AS project_id, t.id AS id, t.area AS area, t.status AS status,
         (SELECT COUNT(*) FROM runs r WHERE r.project_id = t.project_id AND r.task_id = t.id AND r.role = 'worker') AS workers,
         (SELECT COUNT(*) FROM task_events e WHERE e.project_id = t.project_id AND e.task_id = t.id
            AND (e.kind IN ('reject', 'bounced', 'owner_return') OR (e.kind = 'hold_auto' AND instr(e.text, ?) > 0))) AS failures
       FROM tasks t WHERE t.status != 'old' ${tf}`,
    )
    .all(NOT_CLOSED, ...pp);
  const areas = new Map<string, AgentAreaCostRow & { cost: number }>();
  for (const t of taskRows) {
    const cost = taskCost.get(`${t.project_id}\u0000${t.id}`);
    if (cost === undefined) continue;
    const area = String(t.area) || "—";
    const row = areas.get(area) ?? { area, tasks: 0, done_tasks: 0, no_return_tasks: 0, no_return_share: null, avg_cost_usd: null, cost: 0 };
    row.tasks += 1;
    row.cost += cost;
    if (t.status === "done") {
      row.done_tasks += 1;
      if (Number(t.workers) === 1 && Number(t.failures) === 0) row.no_return_tasks += 1;
    }
    areas.set(area, row);
  }
  const by_area = [...areas.values()]
    .map(({ cost, ...row }) => ({
      ...row,
      no_return_share: row.done_tasks === 0 ? null : row.no_return_tasks / row.done_tasks,
      avg_cost_usd: row.tasks === 0 ? null : cost / row.tasks,
    }))
    .sort((a, b) => (a.area < b.area ? -1 : 1));

  return AgentStatsSchema.parse({ period, by_agent: sortRows(byAgent), by_engine: sortRows(byEngine), by_area });
}
