import type { DatabaseSync } from "node:sqlite";
import type { Launch, LaunchProgress, LaunchTask, Runner, ServerEvent, StartLaunch, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { depsState, isMerged, takeBlocker } from "../core/rules.ts";
import { nowSecond } from "../core/time.ts";
import {
  addLaunchTask,
  currentLaunch,
  finishLaunch,
  getLaunchSettings,
  insertLaunch,
  lastLaunch,
  listLaunchTasks,
} from "../db/launches.ts";
import type { LaunchRow, LaunchTaskRow } from "../db/launches.ts";
import { getProject } from "../db/projects.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import type { Pool } from "./pool.ts";

// Планировщик запуска дня: один день на весь сервис, по всем проектам. Раздаёт отмеченные задачи (и зависимые
// от них) исполнителям «только по набору», держит число живых исполнителей сервиса не больше concurrency
// и сам заканчивает день, когда делать нечего. Состояние — в базе (db/launches.ts), переживает перезапуск.

export const LAUNCH_DEFAULT_POLL_MS = 10_000;
export const LAUNCH_DONE_REASON = "отмеченные задачи сделаны";
export const LAUNCH_STOP_REASON = "остановлен владельцем";
export const LAUNCH_RESUME_REASON = "сервис перезапущен, день продолжается";
export const LAUNCH_OWNER_PREFIX = "остальное ждёт решения владельца: ";

export interface LauncherDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  pool: Pick<Pool, "startOnly" | "listAll" | "stop">;
  /** Период проверки по таймеру, пока день идёт; по умолчанию 10 с. */
  pollMs?: number;
  /** Занято вне пула (идущая задача экзамена моделей): эти места дню не раздаются. Нет — 0. */
  busy?: () => number;
}

const RETURN_KINDS = ["reject", "bounced", "owner_return"] as const;

const key = (projectId: number, id: string) => `${projectId}\u0000${id}`;

/** Разрешённые задачи проекта: из дня и (транзитивно) те, у которых в depends_on есть разрешённая. */
export function allowedIds(tasks: Task[], seeds: Iterable<string>): Set<string> {
  const allowed = new Set<string>();
  const ids = new Set(tasks.map((t) => t.id));
  for (const id of seeds) if (ids.has(id)) allowed.add(id);
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of tasks) {
      if (allowed.has(t.id)) continue;
      if (t.depends_on.some((d) => allowed.has(d.trim()))) {
        allowed.add(t.id);
        grew = true;
      }
    }
  }
  return allowed;
}

function byPriority(a: { priority: string; pid: number }, b: { priority: string; pid: number }): number {
  if (a.priority !== b.priority) return a.priority < b.priority ? -1 : 1;
  return a.pid - b.pid;
}

export function createLauncher(deps: LauncherDeps) {
  const { db, board, bus, pool } = deps;
  const pollMs = deps.pollMs ?? LAUNCH_DEFAULT_POLL_MS;

  /** Исполнители, запущенные этим планировщиком в идущем дне: ключ проект+имя. */
  const dayRunners = new Set<string>();
  /** Кэш разрешённых задач по проекту; сбрасывается при любом изменении задач проекта. */
  const allowedCache = new Map<number, Set<string>>();
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;
  let again = false;
  let scheduled = false;
  let disposed = false;

  function running(): LaunchRow | undefined {
    return currentLaunch(db);
  }

  function seedsByProject(launchId: number): Map<number, string[]> {
    const out = new Map<number, string[]>();
    for (const r of listLaunchTasks(db, launchId)) {
      const list = out.get(r.project_id) ?? [];
      list.push(r.task_id);
      out.set(r.project_id, list);
    }
    return out;
  }

  function allowedIn(launchId: number, projectId: number): Set<string> {
    const cached = allowedCache.get(projectId);
    if (cached) return cached;
    const seeds = seedsByProject(launchId).get(projectId) ?? [];
    const set = seeds.length === 0 ? new Set<string>() : allowedIds(listTasks(db, projectId), seeds);
    allowedCache.set(projectId, set);
    return set;
  }

  // предикат для исполнителя: разрешена ли задача в идущем дне
  function onlyFor(launchId: number, projectId: number): (task: Task) => boolean {
    return (task) => {
      if (disposed) return false;
      const cur = running();
      if (!cur || cur.id !== launchId) return false;
      return allowedIn(launchId, projectId).has(task.id);
    };
  }

  function liveDayRunners(): Runner[] {
    return pool.listAll().filter((r) => r.alive && dayRunners.has(key(r.project_id, r.name)));
  }

  function startTimer(): void {
    if (timer || disposed) return;
    timer = setInterval(() => tick(), pollMs);
    timer.unref();
  }

  function stopTimer(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  // проверка по событию — после текущей операции, одна на пачку событий
  function schedule(): void {
    if (scheduled || disposed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      tick();
    });
  }

  interface ProjectPlan {
    pid: number;
    priority: string;
    candidates: number;
    avoid: string[];
  }

  function tick(): void {
    if (disposed) return;
    if (ticking) {
      again = true;
      return;
    }
    ticking = true;
    try {
      do {
        again = false;
        tickOnce();
      } while (again && !disposed);
    } finally {
      ticking = false;
    }
  }

  function tickOnce(): void {
    const launch = running();
    if (!launch) {
      stopTimer();
      return;
    }
    startTimer();
    const seeds = seedsByProject(launch.id);
    const plans: ProjectPlan[] = [];
    // для условия окончания
    let busy = false;
    const pendingOwner: string[] = [];

    for (const [pid, ids] of seeds) {
      const project = getProject(db, pid);
      if (!project || project.archived) continue;
      const all = listTasks(db, pid);
      const allowed = allowedIds(all, ids);
      allowedCache.set(pid, allowed);
      const mine = all.filter((t) => allowed.has(t.id));
      const candidates: Task[] = [];
      for (const t of mine) {
        if (t.status === "new" && takeBlocker(t, all) === null) candidates.push(t);
        else if (project.review && t.status === "review" && !t.reviewer) candidates.push(t);
        if (t.status === "work" || t.status === "review") busy = true;
        if (t.status === "new") {
          const unmerged = depsState(t, all).unmerged;
          if (unmerged.some((d) => allowed.has(d))) busy = true;
        }
      }
      for (const t of mine) {
        if (t.status === "done" && !isMerged(t)) pendingOwner.push(`${t.id} не влита`);
        else if (t.status === "hold") pendingOwner.push(`${t.id} на паузе`);
        else if (t.status === "draft") pendingOwner.push(`${t.id} — черновик`);
        else if (t.status === "new" && takeBlocker(t, all) !== null) pendingOwner.push(`${t.id} ждёт`);
      }
      if (candidates.length === 0) continue;
      const best = candidates.map((t) => t.priority).sort()[0]!;
      const avoid = [
        ...new Set(mine.filter((t) => t.status === "review" && !t.reviewer && t.owner).map((t) => t.owner!)),
      ];
      plans.push({ pid, priority: best, candidates: candidates.length, avoid });
    }

    const live = pool.listAll().filter((r) => r.alive);
    const dayLive = live.filter((r) => dayRunners.has(key(r.project_id, r.name)));
    let free = launch.concurrency - live.length - (deps.busy?.() ?? 0);
    plans.sort(byPriority);
    for (const p of plans) {
      if (free <= 0) break;
      const idle = dayLive.filter((r) => r.project_id === p.pid && r.task_id === null).length;
      let need = p.candidates - idle;
      while (need > 0 && free > 0) {
        const r = pool.startOnly(p.pid, { only: onlyFor(launch.id, p.pid), avoidNames: p.avoid });
        const k = key(p.pid, r.name);
        dayRunners.add(k);
        void r.finished.then(
          () => schedule(),
          () => schedule(),
        );
        need--;
        free--;
      }
    }

    if (plans.length > 0 || busy || liveDayRunners().length > 0) return;
    const reason = pendingOwner.length === 0 ? LAUNCH_DONE_REASON : `${LAUNCH_OWNER_PREFIX}${pendingOwner.join(", ")}`;
    finishLaunch(db, launch.id, "finished", nowSecond(), reason);
    dayRunners.clear();
    stopTimer();
  }

  function onEvent(ev: ServerEvent): void {
    if (disposed) return;
    if (ev.type === "task.changed") {
      allowedCache.delete(ev.project_id);
      if (running()) schedule();
      return;
    }
    if (ev.type === "runner.state") {
      if (!ev.alive && running()) schedule();
      return;
    }
    if (ev.type === "task.event" && ev.event.kind === "take") {
      const launch = running();
      if (!launch) return;
      if (!allowedIn(launch.id, ev.project_id).has(ev.task_id)) return;
      const ref = { project_id: ev.project_id, task_id: ev.task_id };
      if (addLaunchTask(db, launch.id, ref, "dependent", nowSecond())) allowedCache.delete(ev.project_id);
    }
  }

  const unsubscribe = bus.on(onEvent);

  function start(req: StartLaunch): Launch {
    if (running()) throw new BoardError("conflict", "День уже запущен — сначала остановите его");
    const problems: string[] = [];
    for (const ref of req.tasks) {
      const project = getProject(db, ref.project_id);
      if (!project) {
        problems.push(`${ref.task_id}: проект ${ref.project_id} не найден`);
        continue;
      }
      if (project.archived) {
        problems.push(`${ref.task_id}: проект ${project.name} отключён`);
        continue;
      }
      const task = getTask(db, ref.project_id, ref.task_id);
      if (!task) problems.push(`${ref.task_id}: не найдена в проекте ${project.name}`);
      else if (task.status !== "new") problems.push(`${ref.task_id}: не в new (сейчас ${task.status})`);
    }
    if (problems.length > 0) throw new BoardError("bad_request", `Нельзя запустить день: ${problems.join("; ")}`);
    const concurrency = req.concurrency ?? getLaunchSettings(db).concurrency;
    try {
      insertLaunch(db, { concurrency, started: nowSecond(), tasks: req.tasks });
    } catch (e) {
      if (e instanceof Error && /UNIQUE constraint failed/.test(e.message)) {
        throw new BoardError("conflict", "День уже запущен — сначала остановите его");
      }
      throw e;
    }
    allowedCache.clear();
    dayRunners.clear();
    tick();
    return view()!;
  }

  async function stop(reason: string = LAUNCH_STOP_REASON): Promise<Launch | null> {
    const launch = running();
    if (!launch) throw new BoardError("conflict", "День не идёт — останавливать нечего");
    finishLaunch(db, launch.id, "stopped", nowSecond(), reason);
    stopTimer();
    const targets = liveDayRunners();
    await Promise.all(targets.map((r) => pool.stop(r.project_id, r.name)));
    dayRunners.clear();
    return view();
  }

  function resume(): Launch | null {
    const launch = running();
    if (!launch) return view();
    const alive = new Set(pool.listAll().filter((r) => r.alive).map((r) => key(r.project_id, r.name)));
    for (const [pid, ids] of seedsByProject(launch.id)) {
      const all = listTasks(db, pid);
      const allowed = allowedIds(all, ids);
      for (const t of all) {
        if (!allowed.has(t.id) || t.status !== "work") continue;
        if (t.owner && alive.has(key(pid, t.owner))) continue;
        try {
          board.release(pid, t.id, LAUNCH_RESUME_REASON);
        } catch (e) {
          if (!(e instanceof BoardError)) throw e;
        }
      }
    }
    allowedCache.clear();
    tick();
    return view();
  }

  function progressOf(launch: LaunchRow, rows: LaunchTaskRow[], tasks: (Task | undefined)[]): LaunchProgress {
    const p: LaunchProgress = {
      picked: 0,
      dependent: 0,
      work: 0,
      done: 0,
      returned: 0,
      held: 0,
      waiting: 0,
      cost_usd: 0,
      tokens: 0,
    };
    const allByProject = new Map<number, Task[]>();
    const allOf = (pid: number) => {
      let list = allByProject.get(pid);
      if (!list) {
        list = listTasks(db, pid);
        allByProject.set(pid, list);
      }
      return list;
    };
    rows.forEach((r, i) => {
      if (r.origin === "picked") p.picked++;
      else p.dependent++;
      const t = tasks[i];
      if (!t) return;
      if (t.status === "work" || t.status === "review") p.work++;
      else if (t.status === "done" || isMerged(t)) p.done++;
      else if (t.status === "hold") p.held++;
      else if (t.status === "new" && takeBlocker(t, allOf(r.project_id)) !== null) p.waiting++;
    });
    if (rows.length === 0) return p;
    const pairs = rows.map(() => "(?, ?)").join(", ");
    const params = rows.flatMap((r) => [r.project_id, r.task_id]);
    const ret = db
      .prepare(
        `SELECT COUNT(*) AS n FROM task_events
         WHERE (project_id, task_id) IN (VALUES ${pairs})
           AND kind IN (${RETURN_KINDS.map(() => "?").join(", ")}) AND time >= ?`,
      )
      .get(...params, ...RETURN_KINDS, launch.started.slice(0, 16)) as { n: number };
    p.returned = Number(ret.n);
    const use = db
      .prepare(
        `SELECT COALESCE(SUM(u.cost_usd), 0) AS cost_usd,
                COALESCE(SUM(u.input + u.output + u.cache_read + u.cache_write), 0) AS tokens
         FROM runs r JOIN usage u ON u.run_id = r.id
         WHERE (r.project_id, r.task_id) IN (VALUES ${pairs}) AND r.started >= ?`,
      )
      .get(...params, launch.started) as { cost_usd: number; tokens: number };
    p.cost_usd = Math.round(Number(use.cost_usd) * 10000) / 10000;
    p.tokens = Number(use.tokens);
    return p;
  }

  /** Текущий или последний день; дней не было — null. */
  function view(): Launch | null {
    const launch = currentLaunch(db) ?? lastLaunch(db);
    if (!launch) return null;
    const rows = listLaunchTasks(db, launch.id);
    const tasks = rows.map((r) => getTask(db, r.project_id, r.task_id));
    const names = new Map<number, string>();
    const out: LaunchTask[] = [];
    rows.forEach((r, i) => {
      const t = tasks[i];
      if (!t) return;
      let name = names.get(r.project_id);
      if (name === undefined) {
        name = getProject(db, r.project_id)?.name ?? String(r.project_id);
        names.set(r.project_id, name);
      }
      out.push({
        project_id: r.project_id,
        project_name: name,
        task_id: r.task_id,
        title: t.title,
        status: t.status,
        merged: isMerged(t),
        origin: r.origin,
      });
    });
    return {
      id: launch.id,
      status: launch.status,
      concurrency: launch.concurrency,
      started: launch.started,
      finished: launch.finished,
      reason: launch.reason,
      progress: progressOf(launch, rows, tasks),
      tasks: out,
      runners: launch.status === "running" ? liveDayRunners() : [],
    };
  }

  function dispose(): void {
    disposed = true;
    stopTimer();
    unsubscribe();
  }

  return { start, stop, view, resume, tick, dispose };
}

export type Launcher = ReturnType<typeof createLauncher>;
