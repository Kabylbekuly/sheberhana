import type { DatabaseSync } from "node:sqlite";
import { AllDayListSchema, AllDayReportSchema } from "@sheberhana/shared";
import type { AllDayList, AllDayProject, AllDayReport, DayHoldKind, DayPlan, DayUsageRow, Task } from "@sheberhana/shared";
import { listAllTasks } from "../db/tasks.ts";
import {
  buildDayReport,
  holdKey,
  loadDayCounts,
  loadDayEvents,
  loadDayUsage,
  loadHoldKinds,
  usageOf,
} from "./day.ts";
import type { DayEvent } from "./day.ts";

// День по всем неотключённым проектам: те же отчёты, что у проекта (overview/day.ts), вложенные по проектам,
// и итоги — суммы по ним. Запросов к базе — постоянное число, не по проекту и не по задаче.
// В отчёт попадает проект с событиями журнала или запусками за день; сегодня — ещё и проект с непустым планом.

type Row = Record<string, unknown>;

function hasPlan(plan: DayPlan | null): boolean {
  if (!plan) return false;
  return (
    plan.in_work.length + plan.in_review.length + plan.ready.length + plan.blocked.length + plan.waiting_owner.length > 0
  );
}

// Разбивка расхода по всем проектам: строки с одним ключом складываются, порядок — как у проекта.
function mergeRows(lists: DayUsageRow[][]): DayUsageRow[] {
  const byKey = new Map<string, DayUsageRow>();
  for (const list of lists) {
    for (const r of list) {
      const acc = byKey.get(r.key);
      if (acc) {
        acc.runs += r.runs;
        acc.tokens += r.tokens;
        acc.cost_usd += r.cost_usd;
      } else byKey.set(r.key, { ...r });
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.cost_usd - a.cost_usd || b.tokens - a.tokens || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/** Отчёт дня `date` по всем неотключённым проектам; `now` — «YYYY-MM-DD HH:MM». */
export function allDayReport(db: DatabaseSync, date: string, now: string): AllDayReport {
  const today = date === now.slice(0, 10);
  const projects = db.prepare("SELECT id, name FROM projects WHERE archived = 0 ORDER BY id").all() as Row[];

  const events = new Map<number, DayEvent[]>();
  for (const e of loadDayEvents(db, null, date)) {
    const list = events.get(e.project_id) ?? [];
    list.push(e);
    events.set(e.project_id, list);
  }
  const usage = loadDayUsage(db, null, date);

  // в прошлый день задачи нужны только проектам с событиями; сегодня — всем ради плана
  const active = projects.map((p) => Number(p.id)).filter((id) => today || events.has(id) || usage.has(id));
  const tasks = new Map<number, Task[]>();
  for (const t of listAllTasks(db, { projectIds: active })) {
    const list = tasks.get(t.project_id) ?? [];
    list.push(t);
    tasks.set(t.project_id, list);
  }
  const kinds = today ? loadHoldKinds(db, null) : new Map<string, DayHoldKind>();

  const out: AllDayProject[] = [];
  for (const p of projects) {
    const pid = Number(p.id);
    const report = buildDayReport({
      date,
      now,
      tasks: tasks.get(pid) ?? [],
      events: events.get(pid) ?? [],
      usage: usage.get(pid) ?? usageOf([], []),
      holdKind: (id) => kinds.get(holdKey(pid, id)) ?? null,
    });
    if (!events.has(pid) && !usage.has(pid) && !hasPlan(report.plan)) continue;
    out.push({ project_id: pid, project_name: String(p.name), report });
  }

  const totals = { done: 0, merged: 0, bounced: 0, tokens: 0, cost_usd: 0, runs: 0 };
  for (const { report } of out) {
    totals.done += report.done.length;
    totals.merged += report.merged.length;
    totals.bounced += report.bounced.length;
    totals.tokens += report.usage.tokens;
    totals.cost_usd += report.usage.cost_usd;
    totals.runs += report.usage.runs;
  }
  return AllDayReportSchema.parse({
    date,
    today,
    totals: {
      done: totals.done,
      merged: totals.merged,
      bounced: totals.bounced,
      usage: {
        tokens: totals.tokens,
        cost_usd: totals.cost_usd,
        runs: totals.runs,
        by_agent: mergeRows(out.map((p) => p.report.usage.by_agent)),
        by_model: mergeRows(out.map((p) => p.report.usage.by_model)),
      },
    },
    projects: out,
  });
}

/** Дни с событиями журнала или запусками хотя бы в одном неотключённом проекте, от новых к старым. */
export function listAllDays(db: DatabaseSync, limit: number): AllDayList {
  return AllDayListSchema.parse(loadDayCounts(db, null, limit));
}
