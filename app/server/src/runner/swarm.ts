import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_MAX_RUNNERS, SWARM_ASSEMBLE_SUFFIX } from "@sheberhana/shared";
import type { CreateTask, Plan, ServerEvent, SwarmStats, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { isFreeScope, isMerged, takeBlocker } from "../core/rules.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { getTask, listPlanTasks, listTasks } from "../db/tasks.ts";
import { activeSwarmPlans, setSwarmFinished, swarmInfo } from "../planning/swarm-store.ts";
import type { Pool } from "./pool.ts";

// «Рой»: подзадачи одной главной задачи делают до N исполнителей одновременно. Как запуск дня (launch.ts),
// только набор — подзадачи главной: держит не больше min(parallel, свободно) исполнителей «только по набору»,
// поднимает новых, когда подзадачи становятся доступны, и закрывает главную, когда все подзадачи влиты.
// Состояние — в плане (plans.parallel, approved_at, swarm_finished): переживает перезапуск сервиса.

export const SWARM_PREFIX = "swarm";
export const SWARM_DEFAULT_POLL_MS = 10_000;
export const SWARM_RESUME_REASON = "сервис перезапущен, рой продолжается";
export const SWARM_DONE_TEXT = "закрыта сама: все подзадачи роя влиты";

export interface SwarmDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  pool: Pick<Pool, "startOnly" | "list">;
  /** Период проверки по таймеру, пока идёт хоть один рой; по умолчанию 10 с. */
  pollMs?: number;
}

/** ID сборочной подзадачи роя. */
export function assembleId(mainId: string): string {
  return `${mainId}${SWARM_ASSEMBLE_SUFFIX}`;
}

/** Сборочная подзадача: зависит от всех подзадач, scope — их общий, проверка — полная (check проекта). */
export function assembleTask(main: Task, subtasks: Task[]): CreateTask {
  const scope = [...new Set(subtasks.filter((t) => !isFreeScope(t.scope)).flatMap((t) => t.scope.map((s) => s.trim())))];
  const list = subtasks.map((t) => `- ${t.id} — ${t.title}`).join("\n");
  const body = `# ${assembleId(main.id)} — Сборка: ${main.title}

## Цель
Склеить части роя главной задачи ${main.id} и проверить работу целиком.

## Контекст
Главная задача: ${main.id} — ${main.title}. Части делались одновременно разными исполнителями:
${list}
Все они уже влиты в основную ветку.

## Что сделать
- [ ] влить основную ветку в свою и посмотреть, как части стыкуются
- [ ] поправить мелкие стыки (импорты, типы, тексты, общие списки), не переделывая сами части

## Критерии готовности
- [ ] полная проверка проекта проходит

## Как проверить
Глазами проверит владелец после слияния.

## Итог
<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->
`;
  return {
    id: assembleId(main.id),
    title: `Сборка: ${main.title}`.slice(0, 200),
    priority: main.priority,
    scope,
    depends_on: subtasks.map((t) => t.id),
    complexity: "normal",
    parent_id: main.id,
    body,
  };
}

/** Секунды между двумя «YYYY-MM-DD HH:MM:SS» (местное время); не разобралось — 0. */
function secondsBetween(from: string, to: string): number {
  const a = new Date(from.replace(" ", "T")).getTime();
  const b = new Date(to.replace(" ", "T")).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 1000));
}

/** Главная задача плана быстрой задачи: задача плана без parent. */
function planMain(db: DatabaseSync, projectId: number, planId: number): Task | undefined {
  return listPlanTasks(db, projectId, planId).find((t) => t.parent_id === undefined);
}

/** Метрики роя для карточки главной задачи; не главная задача роя — undefined. */
export function swarmStats(db: DatabaseSync, task: Task, now: string = nowSecond()): SwarmStats | undefined {
  if (task.plan_id === undefined || task.parent_id !== undefined) return undefined;
  const info = swarmInfo(db, task.plan_id);
  if (info.parallel <= 1 || info.approved_at === null) return undefined;
  const subs = listTasks(db, task.project_id, { parent: task.id }).filter((t) => t.status !== "old");
  let runs = 0;
  let seconds = 0;
  if (subs.length > 0) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(seconds), 0) AS s FROM runs
         WHERE project_id = ? AND task_id IN (${subs.map(() => "?").join(", ")})`,
      )
      .get(task.project_id, ...subs.map((t) => t.id)) as { n: number | bigint; s: number | bigint | null };
    runs = Number(row.n);
    seconds = Number(row.s ?? 0);
  }
  return {
    plan_id: task.plan_id,
    parallel: info.parallel,
    started: info.approved_at,
    finished: info.swarm_finished,
    wall_seconds: secondsBetween(info.approved_at, info.swarm_finished ?? now),
    agent_seconds: seconds,
    runs,
    subtasks_total: subs.length,
    subtasks_merged: subs.filter((t) => t.status === "done" && isMerged(t)).length,
  };
}

const key = (projectId: number, name: string) => `${projectId}\u0000${name}`;

export function createSwarm(deps: SwarmDeps) {
  const { db, board, bus, pool } = deps;
  const pollMs = deps.pollMs ?? SWARM_DEFAULT_POLL_MS;
  /** Исполнители роя по плану: ключ проект+имя. */
  const runners = new Map<number, Set<string>>();
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;
  let again = false;
  let scheduled = false;
  let disposed = false;

  function startTimer(): void {
    if (timer || disposed) return;
    timer = setInterval(() => tick(), pollMs);
    timer.unref();
  }

  function stopTimer(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function schedule(): void {
    if (scheduled || disposed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      tick();
    });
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
        const plans = activeSwarmPlans(db);
        if (plans.length === 0) stopTimer();
        else startTimer();
        for (const p of plans) tickOne(p);
      } while (again && !disposed);
    } finally {
      ticking = false;
    }
  }

  // предикат исполнителя роя: только подзадачи главной, пока рой идёт
  function onlyFor(planId: number, mainId: string): (task: Task) => boolean {
    return (task) => !disposed && task.parent_id === mainId && swarmInfo(db, planId).swarm_finished === null;
  }

  function finish(planId: number, projectId: number, main: Task): void {
    setSwarmFinished(db, planId, nowSecond());
    runners.delete(planId);
    const cur = getTask(db, projectId, main.id);
    if (!cur) return;
    try {
      if (cur.status === "new") board.closeParent(projectId, main.id, SWARM_DONE_TEXT);
      else board.note(projectId, main.id, "sheber", `рой: все подзадачи влиты, но главная задача в состоянии ${cur.status} — закрыть её сам рой не может`);
    } catch (e) {
      if (!(e instanceof BoardError)) throw e;
      board.note(projectId, main.id, "sheber", `рой: все подзадачи влиты, главная не закрылась: ${e.message}`);
    }
  }

  function tickOne(p: { id: number; project_id: number; parallel: number }): void {
    const pid = p.project_id;
    const project = getProject(db, pid);
    if (!project || project.archived) return;
    const main = planMain(db, pid, p.id);
    if (!main) return;
    const all = listTasks(db, pid);
    const subs = all.filter((t) => t.parent_id === main.id && t.status !== "old");
    if (subs.length > 0 && subs.every((t) => t.status === "done" && isMerged(t))) {
      finish(p.id, pid, main);
      return;
    }
    const candidates = subs.filter(
      (t) => (t.status === "new" && takeBlocker(t, all) === null) || (project.review && t.status === "review" && !t.reviewer),
    );
    if (candidates.length === 0) return;
    const live = pool.list(pid).filter((r) => r.alive);
    const names = runners.get(p.id) ?? new Set<string>();
    runners.set(p.id, names);
    const mine = live.filter((r) => names.has(key(pid, r.name)));
    const idle = mine.filter((r) => r.task_id === null).length;
    const free = (project.max_runners ?? DEFAULT_MAX_RUNNERS) - live.length;
    let need = Math.min(candidates.length - idle, p.parallel - mine.length, free);
    const avoid = [...new Set(subs.filter((t) => t.status === "review" && !t.reviewer && t.owner).map((t) => t.owner!))];
    while (need > 0) {
      const r = pool.startOnly(pid, { only: onlyFor(p.id, main.id), prefix: SWARM_PREFIX, avoidNames: avoid });
      names.add(key(pid, r.name));
      void r.finished.then(
        () => schedule(),
        () => schedule(),
      );
      need--;
    }
  }

  function onEvent(ev: ServerEvent): void {
    if (disposed) return;
    if (ev.type === "task.changed" || (ev.type === "runner.state" && !ev.alive)) {
      if (activeSwarmPlans(db, ev.project_id).length > 0) schedule();
    }
  }

  const unsubscribe = bus.on(onEvent);

  /**
   * Начать рой по утверждённому плану: сборочная подзадача (если её нет), главная ждёт все подзадачи
   * (чтобы её не взял обычный исполнитель), запись в журнал главной и первая раздача исполнителей.
   */
  function start(plan: Plan): void {
    const info = swarmInfo(db, plan.id);
    if (plan.kind !== "task" || info.parallel <= 1 || plan.status !== "approved") return;
    const pid = plan.project_id;
    const main = planMain(db, pid, plan.id);
    if (!main) return;
    let subs = listTasks(db, pid, { parent: main.id }).filter((t) => t.status !== "old");
    if (subs.length === 0) return;
    const asm = assembleId(main.id);
    if (!subs.some((t) => t.id === asm)) {
      board.create(pid, assembleTask(main, subs), { planId: plan.id });
      subs = listTasks(db, pid, { parent: main.id }).filter((t) => t.status !== "old");
    }
    const deps = [...new Set([...main.depends_on, ...subs.map((t) => t.id)])];
    if (deps.length !== main.depends_on.length) board.update(pid, main.id, { depends_on: deps });
    board.note(
      pid,
      main.id,
      "sheber",
      `рой: подзадачи делают до ${info.parallel} исполнителей одновременно; последней идёт сборка ${asm}. Главная закроется сама, когда все подзадачи будут влиты`,
    );
    tick();
  }

  /** После перезапуска сервиса: подзадачи роев в work без живого исполнителя — обратно в new, и раздача. */
  function resume(): void {
    const alive = new Set<string>();
    for (const p of activeSwarmPlans(db)) {
      for (const r of pool.list(p.project_id)) if (r.alive) alive.add(key(p.project_id, r.name));
      const main = planMain(db, p.project_id, p.id);
      if (!main) continue;
      for (const t of listTasks(db, p.project_id, { parent: main.id, status: ["work"] })) {
        if (t.owner && alive.has(key(p.project_id, t.owner))) continue;
        try {
          board.release(p.project_id, t.id, SWARM_RESUME_REASON);
        } catch (e) {
          if (!(e instanceof BoardError)) throw e;
        }
      }
    }
    tick();
  }

  function dispose(): void {
    disposed = true;
    stopTimer();
    unsubscribe();
  }

  return { start, resume, tick, dispose };
}

export type Swarm = ReturnType<typeof createSwarm>;
