import type { DatabaseSync } from "node:sqlite";
import { AUTOPILOT_WHO, DEFAULT_MAX_RUNNERS } from "@sheberhana/shared";
import type { AttentionItem, PlanProvider, Runner, StallCase, Task } from "@sheberhana/shared";
import type { ServiceStall } from "../api/slow-log.ts";
import { effectiveFallback, getFallback, getProjectFallback } from "../db/fallback.ts";
import { getFuse } from "../db/fuse.ts";
import { listProjects } from "../db/projects.ts";
import { activeLimitHits } from "../db/quota.ts";
import { listTasks } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import { listAttention } from "../overview/attention.ts";
import { getPlanThreshold, planProviders } from "../quota/plan-usage.ts";
import { startBlocker } from "../runner/autostart.ts";

// Факты «Осмотра»: дёшево и без модели — из тех же источников, что «Ждёт меня», предохранитель, лимиты подписок
// и журнал службы. «Ждёт меня» считается здесь отдельно от его маршрута (свой проход по расписанию, результат
// кэшируется), так что потолок запросов маршрута «Ждёт меня» осмотр не трогает.

type Row = Record<string, unknown>;

export interface UnmergedFact {
  project_id: number;
  project_name: string;
  task_id: string;
  title: string;
  /** Когда закрыта (updated задачи), «YYYY-MM-DD HH:MM[:SS]» местного времени. */
  closed: string;
  pr: boolean;
}

export interface ProjectFact {
  id: number;
  name: string;
  auto_start: boolean;
  max_runners: number;
  live: number;
  /** Новые задачи, которые можно запустить прямо сейчас (startBlocker при нуле живых), в порядке очереди. */
  startable: Pick<Task, "id" | "title" | "updated">[];
  fused: boolean;
  limited: boolean;
  /** Последняя активность очереди: конец последнего запуска или взятие задачи; нет — null. */
  last_activity: string | null;
}

export interface ConflictFact {
  project_id: number;
  project_name: string;
  task_id: string;
  title: string;
  status: string;
  /** Файлы, где ветка конфликтует с основной. */
  files: string[];
  /** На сколько коммитов основная ушла вперёд от ветки. */
  behind: number;
}

/** Звено, на которое можно отдать задачу другого движка. */
export interface AltLink {
  engine: string;
  model?: string;
}

export interface LookFacts {
  now: Date;
  attention: AttentionItem[];
  unmerged: UnmergedFact[];
  projects: ProjectFact[];
  plans: PlanProvider[];
  threshold: number;
  stalls: ServiceStall[];
  /** Случаи остановки из журнала за час (со снимком причины); без журнала — пусто. */
  stallCases: StallCase[];
  conflicts: ConflictFact[];
  /** Другое звено запасной цепочки проекта для движка engine (не тот же движок, без активного лимита). */
  altLink: (projectId: number, engine: string) => AltLink | null;
  /** Задачи с явно заданным движком в new/hold: для «отдать другому движку» при лимите подписки. */
  pinned: { project_id: number; project_name: string; task_id: string; title: string; engine: string; status: string }[];
}

const UNMERGED_SQL = `
SELECT t.project_id, p.name AS project_name, t.id, t.title, t.updated, p.merge_mode
FROM tasks t JOIN projects p ON p.id = t.project_id
WHERE p.archived = 0 AND t.status = 'done' AND (t.merged IS NULL OR t.merged = '')
ORDER BY t.updated, t.project_id, t.id`;

const ACTIVITY_SQL = `
SELECT project_id, MAX(time) AS time FROM (
  SELECT project_id, COALESCE(finished, started) AS time FROM runs
  UNION ALL
  SELECT project_id, time FROM task_events WHERE kind IN ('take', 'merged')
) GROUP BY project_id`;

const PINNED_SQL = `
SELECT t.project_id, p.name AS project_name, t.id, t.title, t.engine, t.status
FROM tasks t JOIN projects p ON p.id = t.project_id
WHERE p.archived = 0 AND t.status IN ('new', 'hold') AND t.engine IS NOT NULL AND t.engine <> ''
ORDER BY t.project_id, t.priority, t.id`;

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export interface CollectDeps {
  db: DatabaseSync;
  runners: Runner[];
  stalls: ServiceStall[];
  stallCases?: StallCase[];
  now?: Date;
}

/** Синхронная часть фактов: база, пул, кэш лимитов подписок, журнал службы. */
export function collectFacts(deps: CollectDeps): Omit<LookFacts, "conflicts"> {
  const { db, runners } = deps;
  const now = deps.now ?? new Date();
  const attention = listAttention(db, { runners, now }).items;
  const unmerged: UnmergedFact[] = (db.prepare(UNMERGED_SQL).all() as Row[]).map((r) => ({
    project_id: Number(r.project_id),
    project_name: str(r.project_name),
    task_id: str(r.id),
    title: str(r.title),
    closed: str(r.updated),
    pr: str(r.merge_mode) === "pr",
  }));
  const activity = new Map<number, string>();
  for (const r of db.prepare(ACTIVITY_SQL).all() as Row[]) if (r.time != null) activity.set(Number(r.project_id), str(r.time));
  const hits = activeLimitHits(db, now);
  const limitedEngines = new Set(hits.map((h) => h.engine));
  const limited = new Set(hits.map((h) => h.project_id));

  const projects: ProjectFact[] = [];
  for (const p of listProjects(db)) {
    if (p.archived) continue;
    const all = listTasks(db, p.id);
    const max = p.max_runners ?? DEFAULT_MAX_RUNNERS;
    const live = runners.filter((r) => r.alive && r.project_id === p.id).length;
    const startable = all
      .filter((t) => t.status === "new" && startBlocker(t, all, Math.max(max, 1), 0) === null)
      .map((t) => ({ id: t.id, title: t.title, updated: t.updated }));
    projects.push({
      id: p.id,
      name: p.name,
      auto_start: p.auto_start === true,
      max_runners: max,
      live,
      startable,
      fused: getFuse(db, p.id) !== null,
      limited: limited.has(p.id),
      last_activity: activity.get(p.id) ?? null,
    });
  }

  const threshold = getPlanThreshold(db);
  const plans = planProviders(db, now);
  // движок занят, только когда заняты все его аккаунты: свободный соседний аккаунт ещё берёт работу
  const busyPlan = new Set(
    [...new Set(plans.map((pl) => pl.engine))].filter((e) => plans.filter((pl) => pl.engine === e).every((pl) => (pl.max_pct ?? 0) >= threshold)),
  );
  const global = getFallback(db);
  const altLink = (projectId: number, engine: string): AltLink | null => {
    const { chain } = effectiveFallback(global, getProjectFallback(db, projectId));
    const link = chain.links.find((l) => l.engine !== engine && !limitedEngines.has(l.engine) && !busyPlan.has(l.engine));
    return link ? { engine: link.engine, ...(link.model ? { model: link.model } : {}) } : null;
  };
  const pinned = (db.prepare(PINNED_SQL).all() as Row[]).map((r) => ({
    project_id: Number(r.project_id),
    project_name: str(r.project_name),
    task_id: str(r.id),
    title: str(r.title),
    engine: str(r.engine),
    status: str(r.status),
  }));

  return { now, attention, unmerged, projects, plans, threshold, stalls: deps.stalls, stallCases: deps.stallCases ?? [], altLink, pinned };
}

/** Есть ли пункт «автопилот выключен сервисом» по проекту. */
export function autopilotOff(items: AttentionItem[]): AttentionItem[] {
  return items.filter((i) => i.kind === "automation_off" && i.who === AUTOPILOT_WHO);
}

export interface ConflictProbe {
  /** Сколько коммитов основная впереди ветки и конфликтующие файлы; ветки нет — null. */
  (repo: string, main: string, branch: string): Promise<{ behind: number; files: string[] } | null>;
}

/** Проба по git: rev-list --count и merge-tree --write-tree (git ≥ 2.38); ничего не меняет в репозитории. */
export const gitConflictProbe: ConflictProbe = async (repo, main, branch) => {
  const exists = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (exists.code !== 0) return null;
  const count = await git(repo, ["rev-list", "--count", `refs/heads/${branch}..${main}`]);
  const behind = count.code === 0 ? Number(count.stdout.trim()) || 0 : 0;
  if (behind === 0) return { behind, files: [] };
  const mt = await git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", main, `refs/heads/${branch}`]);
  // код 1 — конфликт: первая строка — дерево, дальше — файлы с конфликтом
  if (mt.code !== 1) return { behind, files: [] };
  const files = mt.stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return { behind, files: [...new Set(files)] };
};

/** Сколько веток проверять за один осмотр: каждая — пара быстрых команд git. */
export const CONFLICT_PROBE_MAX = 20;

/**
 * Ветки задач, отставшие от основной с конфликтом: закрытые невлитые и возвращённые со слияния (bounced).
 * Ошибка git по одной ветке — пропуск этой ветки.
 */
export async function collectConflicts(
  db: DatabaseSync,
  facts: Pick<LookFacts, "unmerged" | "attention">,
  probe: ConflictProbe = gitConflictProbe,
): Promise<ConflictFact[]> {
  const repos = new Map<number, { path: string; main: string }>();
  for (const p of listProjects(db)) if (!p.archived) repos.set(p.id, { path: p.path, main: p.main_branch });
  const cands = [
    ...facts.unmerged.filter((u) => !u.pr).map((u) => ({ ...u, status: "done" })),
    ...facts.attention
      .filter((i) => i.kind === "bounced" && i.task_id !== null)
      .map((i) => ({ project_id: i.project_id, project_name: i.project_name, task_id: i.task_id!, title: i.title ?? "", status: "new" })),
  ].slice(0, CONFLICT_PROBE_MAX);
  const out: ConflictFact[] = [];
  for (const c of cands) {
    const repo = repos.get(c.project_id);
    if (!repo) continue;
    try {
      const r = await probe(repo.path, repo.main, `task/${c.task_id}`);
      if (r && r.files.length > 0) {
        out.push({ project_id: c.project_id, project_name: c.project_name, task_id: c.task_id, title: c.title, status: c.status, files: r.files, behind: r.behind });
      }
    } catch {
      // ветку не прочитать — пропускаем
    }
  }
  return out;
}
