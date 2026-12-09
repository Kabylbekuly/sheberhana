import type { DatabaseSync } from "node:sqlite";
import type { Project, Task } from "@sheberhana/shared";
import { LANDED_MARK, chainBaseOf, chainBelow, chainModeOf, epicParentOf, stackedOn, unmergedAncestors } from "../core/rules.ts";
import { getProject } from "../db/projects.ts";
import { listTasks, updateTask } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import { branchExists, ensureBranch } from "../git/worktree.ts";

// Режим цепочки (chain_mode): зависимая задача стартует от ветки невлитой предыдущей, промежуточные звенья
// проходят только check, линзы смотрят конец цепочки, слияние — один раз: вершина стопки вливается, звенья под ней
// с веткой внутри основной помечаются влитыми. Правила взятия — core/rules.ts (chainBaseOf и соседи).

/** Ветки звена, от которого стартует задача, нет: стартовать от основной — потерять его коммиты. */
export class ChainBranchMissing extends Error {}

/**
 * Ветка, от которой создаётся рабочая копия задачи: в режиме цепочки — task/<вершина стопки> (включая звено или
 * сестру большой задачи на паузе), у подзадачи большой задачи без сестры на паузе — task/<родитель> (первая
 * подзадача создаёт её от основной), иначе основная.
 * Закрытое звено без ветки — ChainBranchMissing: задача не должна молча уйти от основной.
 * Звено на паузе без ветки (ещё не было коммитов) — старт как без него (его основа, task/<родитель> или основная).
 */
export async function chainStartBranch(db: DatabaseSync, project: Project, id: string): Promise<string> {
  // чтение проекта освежает флаг chainModeOf (setChainMode в toProject): после перезапуска он ещё пуст
  getProject(db, project.id);
  const all = listTasks(db, project.id);
  const task = all.find((t) => t.id === id);
  // подзадачу вернули после влития в ветку родителя (владелец, пауза): старая метка влития больше не верна
  if (task && task.status !== "done" && task.merged?.startsWith(LANDED_MARK)) updateTask(db, project.id, id, { merged: "" });
  const parent = task ? epicParentOf(task, all) : undefined;
  const fallback = async (): Promise<string> => {
    if (!parent) return project.main_branch;
    const br = `task/${parent.id}`;
    if (!(await ensureBranch(project.path, br, project.main_branch))) {
      throw new ChainBranchMissing(`ветку большой задачи ${br} не удалось создать от ${project.main_branch}`);
    }
    return br;
  };
  if (!task) return fallback();
  const byId = new Map(all.map((t) => [t.id, t]));
  const seen = new Set<string>([task.id]);
  let base = chainBaseOf(task, all);
  while (base !== null && !seen.has(base)) {
    seen.add(base);
    if (await branchExists(project.path, `task/${base}`)) return `task/${base}`;
    const link = byId.get(base);
    if (link?.status === "hold") {
      // у звена на паузе может не быть ветки (ни одного коммита) — стартуем как без него: от его основы или родителя/main
      base = chainBaseOf(link, all);
      continue;
    }
    throw new ChainBranchMissing(`звено цепочки ${base} не влито, а ветки task/${base} нет — старт от ${project.main_branch} потерял бы его коммиты`);
  }
  return fallback();
}

/** Вершина стопки и звенья под ней (от корня к вершине). */
export interface ChainStack {
  tip: Task;
  below: Task[];
}

/** Что делать со слиянием задачи: null — обычное слияние; wait — ждать конца цепочки; stacks — влить вершины. */
export type ChainMergePlan = null | { wait: string } | { stacks: ChainStack[] };

/** Звенья от корня к вершине: у предка меньше невлитых предков. */
function rootFirst(tasks: Task[], all: Task[]): Task[] {
  const depth = new Map(tasks.map((t) => [t.id, unmergedAncestors(t, all).length]));
  return [...tasks].sort((a, b) => depth.get(a.id)! - depth.get(b.id)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * План слияния закрытой задачи в режиме цепочки. Ждём, пока под задачей есть незакрытое звено (пауза, работа) или
 * над ней в стопке есть звено не в done или с идущими линзами. Над задачей всё закрыто — вливаются вершины стопок
 * (задача уйдёт с ними). Задача сама вершина со звеньями под ней — её стопка. Иначе обычное слияние.
 */
export function chainMergePlan(task: Task, all: Task[]): ChainMergePlan {
  if (!chainModeOf(task.project_id)) return null;
  const under = unmergedAncestors(task, all).filter((t: Task) => t.status !== "done" || t.lenses_pending === true);
  if (under.length > 0) {
    return { wait: `${task.id} — звено цепочки: ждёт ${under.map((t) => `${t.id} (${t.status})`).join(", ")}` };
  }
  const above = stackedOn(task, all);
  const busy = above.filter((d) => d.status !== "done" || d.lenses_pending);
  if (busy.length > 0) {
    const what = busy.map((d) => `${d.id} (${d.lenses_pending ? "линзы" : d.status})`).join(", ");
    return { wait: `${task.id} — звено цепочки, слияние в конце цепочки: ждёт ${what}` };
  }
  if (above.length > 0) {
    const tips = above.filter((d) => stackedOn(d, all).length === 0);
    return { stacks: tips.map((tip) => ({ tip, below: rootFirst(chainBelow(tip, all), all) })) };
  }
  const below = chainBelow(task, all);
  return below.length > 0 ? { stacks: [{ tip: task, below: rootFirst(below, all) }] } : null;
}

/** Ветка задачи уже внутри основной (влилась вместе с вершиной стопки). Нет ветки — false: решит обычное слияние. */
export async function branchInMain(repo: string, id: string, main: string): Promise<boolean> {
  if (!(await branchExists(repo, `task/${id}`))) return false;
  return (await git(repo, ["merge-base", "--is-ancestor", `refs/heads/task/${id}`, `refs/heads/${main}`])).code === 0;
}
