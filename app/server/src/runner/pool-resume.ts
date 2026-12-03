import type { Project, Task } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { budgetOver } from "../core/budget.ts";
import type { LensRunner } from "../core/lenses.ts";
import { takeBlocker } from "../core/rules.ts";
import { getAgent } from "../db/agents.ts";
import { currentLaunch } from "../db/launches.ts";
import { getProject, listProjects } from "../db/projects.ts";
import { usageSince } from "../db/runs.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import type { MergeQueue } from "./merge-queue.ts";
import type { PoolCore } from "./pool-start.ts";

// Возобновление после перезапуска сервиса (runner/pool.ts): возвраты PR и брошенные линзы.

export interface ResumeDeps extends Pick<PoolCore, "db" | "engines" | "entries" | "key" | "ofProject" | "spawn"> {
  mergeQueue: MergeQueue;
  lenses: LensRunner;
  /** Сигнал линз сейчас: остановка пула пересоздаёт его контроллер. */
  lensSignal: () => AbortSignal;
}

/** "stop" — исчерпан дневной предел параллельности, "project" — предел исполнителей проекта. */
type ResumeStep = "next" | "project" | "stop";

export function createResume(d: ResumeDeps) {
  const { db, engines, entries, key, ofProject, spawn, mergeQueue, lenses } = d;

  function resumePrReturns(): void {
    for (const project of listProjects(db)) {
      if (project.archived || project.merge_mode !== "pr") continue;
      const since = `${nowSecond().slice(0, 10)} 00:00:00`;
      if (project.default_budget_usd && budgetOver(usageSince(db, since, project.id), { usd: project.default_budget_usd }, since)) continue;
      for (const task of listTasks(db, project.id, { status: ["new"] })) {
        // Сбой одной задачи не мешает возобновить остальные возвраты; ошибка — в журнал сервиса.
        let step: ResumeStep = "next";
        try {
          step = resumeOne(project, task);
        } catch (error) {
          console.error(`Ошибка возобновления возврата PR ${task.id}:`, error);
        }
        if (step === "stop") return;
        if (step === "project") break;
      }
    }
  }

  function resumeOne(project: Project, task: Task): ResumeStep {
    const name = task.pr_return_owner;
    if (!name || entries.get(key(project.id, name))?.alive) return "next";
    const previous = entries.get(key(project.id, name));
    if (previous?.reason && /остановлен|потолок|лимит движка|ОШИБКА/.test(previous.reason)) return "next";
    if (takeBlocker(task, listTasks(db, project.id))) return "next";
    const day = currentLaunch(db);
    if (day && [...entries.values()].filter((e) => e.alive).length >= day.concurrency) return "stop";
    if (ofProject(project.id).filter((e) => e.alive).length >= (project.max_runners ?? 5)) return "project";
    const last = db.prepare("SELECT agent_id, engine FROM runs WHERE project_id = ? AND task_id = ? AND role = 'worker' ORDER BY id DESC LIMIT 1")
      .get(project.id, task.id);
    const engine = String(last?.engine ?? task.engine ?? "claude");
    if (!engines[engine]) return "next";
    // Агент роли мог быть выбран безымянным исполнителем; сохраняем имя исполнителя и его фильтр задачи.
    const agent = last?.agent_id ? getAgent(db, Number(last.agent_id)) : undefined;
    if (agent && [...entries.values()].some((e) => e.alive && e.agentId === agent.id)) return "next";
    spawn({ projectId: project.id, name, engine, review: project.review, autoMerge: project.auto_merge,
      budget: {}, runStart: nowSecond(), only: (t: Task) => t.id === task.id,
    });
    return "next";
  }

  /** Перезапуск линз, оставшихся с прошлого запуска сервиса или после остановки исполнителя. */
  function resumeLenses(): string[] {
    const names = Object.keys(engines);
    if (names.length === 0) return [];
    const busy = (pid: number, id: string) => ofProject(pid).some((e) => e.alive && e.taskId === id);
    return lenses.resume({
      engine: names.includes("claude") ? "claude" : names[0]!,
      signal: d.lensSignal(),
      skip: busy,
      after: (pid, id) => {
        const t = getTask(db, pid, id);
        const p = getProject(db, pid);
        if (t?.status === "done" && (p?.auto_merge || p?.merge_mode === "pr")) void mergeQueue.mergeOne(pid, id, true).catch(() => undefined);
      },
    });
  }

  return { resumePrReturns, resumeLenses };
}
