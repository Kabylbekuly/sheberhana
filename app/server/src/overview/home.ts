import type { DatabaseSync } from "node:sqlite";
import { HomeSchema } from "@sheberhana/shared";
import type { Home, HomeDayCounts, HomeDayPoint, HomeLive, HomeTopAgent, Runner, TaskEventKind } from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import { nowSecond } from "../core/time.ts";
import { listAgents, listModels } from "../db/agents.ts";
import { listRoles } from "../db/roles.ts";
import { ratingRows } from "../ratings/compute.ts";

// Данные верха главной: сегодня против вчера, 14 суток, живые исполнители, топ агентов, расход.
// Сутки — локальные, как в /api/days. Запросов к базе — постоянное число.

type Row = Record<string, unknown>;

const DAYS = 14;
const TOP = 5;
const TOKENS = "(COALESCE(u.input, 0) + COALESCE(u.output, 0) + COALESCE(u.cache_read, 0) + COALESCE(u.cache_write, 0))";
const HOLD_KINDS = new Set<TaskEventKind>(["hold", "hold_owner", "hold_auto"]);

const pad = (n: number) => String(n).padStart(2, "0");
const dateOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function minutes(a: string, b: string): number {
  const ms = (s: string) => new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16)).getTime();
  return Math.max(0, Math.round((ms(b) - ms(a)) / 60_000));
}

const emptyCounts = (): HomeDayCounts => ({ created: 0, taken: 0, merged: 0, held: 0, returned: 0 });

export interface HomeOptions {
  project?: number;
  runners: Runner[];
  now?: Date;
}

export function buildHome(db: DatabaseSync, opts: HomeOptions): Home {
  const now = opts.now ?? new Date();
  const project = opts.project ?? null;
  const today = dateOf(now);
  const dates: string[] = [];
  for (let i = DAYS - 1; i >= 0; i--) dates.push(dateOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  const first = dates[0]!;
  const yesterday = dates[DAYS - 2]!;

  // вчера — только до того же часа и минуты, что сейчас; весь вчерашний день — в yesterday_full
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const yesterdayPart = emptyCounts();

  const scope = "((?1 IS NULL AND project_id IN (SELECT id FROM projects WHERE archived = 0)) OR project_id = ?1)";

  // события журнала за 14 суток; текст нужен только старым записям без вида (eventKind) — у остальных не читается
  const counts = new Map<string, HomeDayCounts>(dates.map((d) => [d, emptyCounts()]));
  const merges: { project_id: number; task_id: string; time: string }[] = [];
  for (const r of db
    .prepare(
      `SELECT project_id, task_id, time, who, CASE WHEN kind IS NULL OR kind = '' THEN text END AS text, kind
       FROM task_events WHERE ${scope} AND time >= ?2 AND time <= ?3 ORDER BY time, id`,
    )
    .all(project, `${first} 00:00`, `${today} 23:59`) as Row[]) {
    const kind = (String(r.kind ?? "") !== "" ? String(r.kind) : eventKind(String(r.text ?? ""), String(r.who))) as TaskEventKind;
    const time = String(r.time);
    const day = time.slice(0, 10);
    const c = counts.get(day);
    if (!c) continue;
    const targets = day === yesterday && time.slice(11, 16) <= hm ? [c, yesterdayPart] : [c];
    for (const t of targets) {
      if (kind === "created") t.created++;
      else if (kind === "take") t.taken++;
      else if (kind === "merged") t.merged++;
      else if (HOLD_KINDS.has(kind)) t.held++;
      else if (kind === "reject") t.returned++;
    }
    if (kind === "merged") merges.push({ project_id: Number(r.project_id), task_id: String(r.task_id), time });
  }

  // время от взятия до слияния: последнее взятие не позже слияния
  const takes = new Map<string, string[]>();
  if (merges.length > 0) {
    for (const r of db
      .prepare(`SELECT project_id, task_id, time FROM task_events WHERE ${scope} AND kind = 'take' ORDER BY time, id`)
      .all(project) as Row[]) {
      const k = `${r.project_id} ${r.task_id}`;
      const list = takes.get(k) ?? [];
      list.push(String(r.time));
      takes.set(k, list);
    }
  }
  const spans = new Map<string, number[]>();
  for (const m of merges) {
    const t = (takes.get(`${m.project_id} ${m.task_id}`) ?? []).filter((x) => x <= m.time).at(-1);
    if (t === undefined) continue;
    const day = m.time.slice(0, 10);
    spans.set(day, [...(spans.get(day) ?? []), minutes(t, m.time)]);
  }

  // расход по дням
  const cost = new Map<string, number>();
  const tokens = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT substr(r.started, 1, 10) AS day, COALESCE(SUM(u.cost_usd), 0) AS cost, COALESCE(SUM(${TOKENS}), 0) AS tokens
       FROM runs r LEFT JOIN usage u ON u.run_id = r.id
       WHERE ((?1 IS NULL AND r.project_id IN (SELECT id FROM projects WHERE archived = 0)) OR r.project_id = ?1)
         AND substr(r.started, 1, 10) >= ?2 AND substr(r.started, 1, 10) <= ?3
       GROUP BY day`,
    )
    .all(project, first, today) as Row[]) {
    cost.set(String(r.day), Number(r.cost));
    tokens.set(String(r.day), Number(r.tokens));
  }

  const days: HomeDayPoint[] = dates.map((date) => {
    const c = counts.get(date)!;
    const s = spans.get(date) ?? [];
    return {
      date,
      merged: c.merged,
      returned: c.returned,
      avg_minutes: s.length ? Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 10) / 10 : 0,
      cost_usd: cost.get(date) ?? 0,
    };
  });
  const sum = (m: Map<string, number>, from: string) => [...m].reduce((a, [d, v]) => (d >= from ? a + v : a), 0);

  return HomeSchema.parse({
    date: today,
    project_id: project,
    today: counts.get(today)!,
    yesterday: yesterdayPart,
    yesterday_full: counts.get(yesterday)!,
    days,
    live: liveOf(db, opts.runners, project, nowSecond(now)),
    top_agents: topAgents(db, project, now),
    usage_today: { cost_usd: cost.get(today) ?? 0, tokens: tokens.get(today) ?? 0 },
    usage_14d: { cost_usd: sum(cost, first), tokens: sum(tokens, first) },
  });
}

function liveOf(db: DatabaseSync, runners: Runner[], project: number | null, nowSec: string): HomeLive[] {
  const alive = runners.filter((r) => r.alive && (project === null || r.project_id === project));
  if (alive.length === 0) return [];
  const projects = new Map((db.prepare("SELECT id, name FROM projects WHERE archived = 0").all() as Row[]).map((p) => [Number(p.id), String(p.name)]));
  const titles = new Map<string, string>();
  for (const t of db.prepare("SELECT project_id, id, title FROM tasks").all() as Row[]) titles.set(`${t.project_id} ${t.id}`, String(t.title));
  // текущий запуск исполнителя: самый свежий идущий по задаче
  const current = new Map<string, Row>();
  for (const r of db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY id").all() as Row[]) {
    current.set(`${r.project_id} ${r.task_id}`, r);
  }
  const agents = new Map(listAgents(db).map((a) => [a.id, a]));
  const roles = new Map(listRoles(db).map((r) => [r.id, r]));
  const models = new Map<string, string>();
  for (const m of listModels(db)) if (!models.has(m.model_id)) models.set(m.model_id, m.name || m.model_id);

  const out: HomeLive[] = [];
  for (const r of alive) {
    if (!projects.has(r.project_id)) continue;
    const run = r.task_id !== null ? current.get(`${r.project_id} ${r.task_id}`) : undefined;
    const agentId = r.agent_id ?? (run && run.agent_id !== null ? Number(run.agent_id) : undefined);
    const agent = agentId !== undefined ? agents.get(agentId) : undefined;
    const role = agent?.role_id !== undefined ? roles.get(agent.role_id) : undefined;
    const model = agent?.model ?? (run?.model ? String(run.model) : "");
    const modelName = model ? (models.get(model) ?? model) : run ? String(run.engine) : "";
    const label = agent && role ? `${role.title} · ${modelName}` : modelName ? `${r.name} · ${modelName}` : r.name;
    out.push({
      project_id: r.project_id,
      project_name: projects.get(r.project_id)!,
      runner: r.name,
      task_id: r.task_id,
      task_title: r.task_id !== null ? (titles.get(`${r.project_id} ${r.task_id}`) ?? null) : null,
      since: r.since ?? nowSec,
      label,
      agent_id: agent?.id ?? null,
      role: r.role ?? agent?.role ?? null,
    });
  }
  return out.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.runner < b.runner ? -1 : 1));
}

// Рейтинг считается по всем проектам: расчёт в ratings/ не знает проекта, поэтому фильтр по проекту на него не действует.
function topAgents(db: DatabaseSync, _project: number | null, now: Date): HomeTopAgent[] {
  return ratingRows(db, { days: 30, now })
    .filter((r) => r.tasks >= 1)
    .sort(
      (a, b) =>
        (b.owner_stars ?? -1) - (a.owner_stars ?? -1) ||
        b.tasks - a.tasks ||
        (a.kind === b.kind ? 0 : a.kind === "agent" ? -1 : 1) ||
        a.label.localeCompare(b.label),
    )
    .slice(0, TOP)
    .map((r) => ({
      key: r.key,
      agent_id: r.agent_id,
      label: r.label,
      owner_stars: r.owner_stars,
      first_time_pct: Math.round((r.first_time / r.tasks) * 100),
      merged: r.tasks,
    }));
}
