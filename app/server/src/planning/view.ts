import type { DatabaseSync } from "node:sqlite";
import { SWARM_ASSEMBLE_SUFFIX } from "@sheberhana/shared";
import type { Plan, PlanApproveResult, PlanDetail, PlanDiscardResult, PlanIssue, PlanListItem, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { closePlanQuestions } from "../kb/plan-questions.ts";
import { updatePlan } from "../db/plans.ts";
import { getProject } from "../db/projects.ts";
import { getRun, getUsage } from "../db/runs.ts";
import { getTaskDetail, listPlanTasks, listTasks } from "../db/tasks.ts";
import { withContractDeps } from "./contract-deps.ts";
import { planEstimateSums } from "./estimates.ts";
import { blockedTasks, orderByDeps, planIssues, planWidth, planWidthText, swarmIssues } from "./checks.ts";
import { setPlanApproved, swarmInfo, withSwarmFields } from "./swarm-store.ts";
import { withFillFields } from "./fill-store.ts";

// Представления плана для API и действия владельца над ним: утвердить и отклонить.

export interface PlanOpsDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
}

/** Рой: быстрая задача с parallel > 1. */
export function isSwarmPlan(db: DatabaseSync, plan: Plan): boolean {
  return plan.kind === "task" && swarmInfo(db, plan.id).parallel > 1;
}

export function planListItem(db: DatabaseSync, plan: Plan): PlanListItem {
  const tasks = listPlanTasks(db, plan.project_id, plan.id);
  const run = plan.run_id !== null ? (getRun(db, plan.run_id) ?? null) : null;
  const usage = run ? (getUsage(db, run.id) ?? null) : null;
  return {
    ...withFillFields(db, withSwarmFields(db, plan)),
    ...planEstimateSums(db, plan.project_id, plan.id),
    tasks_total: tasks.length,
    tasks_draft: tasks.filter((t) => t.status === "draft").length,
    run,
    usage,
  };
}

/**
 * Замечания проверок по черновикам плана; тело задачи берётся из базы.
 * У роя пересечение scope подзадач — ошибка (с путями), а не предупреждение; добавлены правила роя.
 */
function draftIssues(db: DatabaseSync, plan: Plan, tasks: Task[]): PlanIssue[] {
  const drafts = tasks
    .filter((t) => t.status === "draft")
    .map((t) => ({
      id: t.id,
      parent_id: t.parent_id,
      scope: t.scope,
      depends_on: t.depends_on,
      body: getTaskDetail(db, plan.project_id, t.id)?.body ?? "",
    }));
  const known = listTasks(db, plan.project_id).map((t) => t.id);
  const appendOnly = projectAppendOnly(db, plan);
  const base = planIssues(drafts, known, appendOnly);
  if (!isSwarmPlan(db, plan) || drafts.length === 0) return base;
  const subtasks = drafts.filter((t) => t.parent_id !== undefined);
  const out = base.filter((i) => i.kind !== "scope_overlap");
  if (subtasks.length === 0) {
    const mains = drafts.map((t) => t.id);
    out.push({ kind: "no_scope", level: "error", task_ids: mains, text: "рой: нет подзадач — делить работу между исполнителями нечего" });
  }
  return [...out, ...swarmIssues(subtasks, SWARM_ASSEMBLE_SUFFIX, appendOnly)];
}

/** Пути «только дописывать» проекта плана; проекта нет — пусто. */
function projectAppendOnly(db: DatabaseSync, plan: Plan): string[] {
  return getProject(db, plan.project_id)?.append_only ?? [];
}

/** Ширина плана по его задачам (кроме закрытых без выполнения); задач нет — нет поля. */
function parallelism(db: DatabaseSync, plan: Plan, tasks: Task[]): PlanDetail["parallelism"] {
  const live = tasks.filter((t) => t.status !== "old");
  if (live.length === 0) return undefined;
  const w = planWidth(live, projectAppendOnly(db, plan));
  return { ...w, text: planWidthText(w) };
}

type TaskWithBody = Task & { body: string };

function withBody(db: DatabaseSync, plan: Plan, t: Task): TaskWithBody {
  return { ...t, body: getTaskDetail(db, plan.project_id, t.id)?.body ?? "" };
}

/** «Было → стало» у быстрой задачи: текст владельца, главная задача плана и её подзадачи из плана. */
function quickView(db: DatabaseSync, plan: Plan, tasks: Task[]): NonNullable<PlanDetail["quick"]> {
  const main = tasks.find((t) => t.parent_id === undefined) ?? null;
  const subtasks = main ? tasks.filter((t) => t.parent_id === main.id) : [];
  return {
    text: plan.goal,
    main: main ? withBody(db, plan, main) : null,
    subtasks: subtasks.map((t) => withBody(db, plan, t)),
  };
}

export function planDetail(db: DatabaseSync, plan: Plan): PlanDetail {
  const tasks = orderByDeps(withContractDeps(listPlanTasks(db, plan.project_id, plan.id)));
  const detail: PlanDetail = { ...planListItem(db, plan), tasks, issues: draftIssues(db, plan, tasks) };
  if (plan.kind === "task") detail.quick = quickView(db, plan, tasks);
  const width = parallelism(db, plan, tasks);
  if (width) detail.parallelism = width;
  return detail;
}

export function approvePlan({ db, board, bus }: PlanOpsDeps, plan: Plan): PlanApproveResult {
  if (plan.status !== "ready") {
    throw new BoardError("conflict", `План №${plan.id} в состоянии «${plan.status}» — утверждать можно только план, который ждёт утверждения`);
  }
  const stored = listPlanTasks(db, plan.project_id, plan.id);
  const tasks = withContractDeps(stored);
  const issues = draftIssues(db, plan, tasks);
  // рой целиком или никак: часть подзадач без остальных одновременно не пойдёт
  if (isSwarmPlan(db, plan)) {
    const errors = issues.filter((i) => i.level === "error").map((i) => i.text);
    if (errors.length > 0) throw new BoardError("conflict", `План роя №${plan.id} не утверждён: ${errors.join("; ")}`);
  }
  const blocked = blockedTasks(issues);
  // автосвязи на контракт сохраняются до публикации; задачи с ошибками (в т.ч. цикл) не трогаем и не публикуем
  for (const t of tasks) {
    const before = stored.find((x) => x.id === t.id);
    if (!before || blocked.has(t.id) || before.depends_on.length === t.depends_on.length) continue;
    board.update(plan.project_id, t.id, { depends_on: t.depends_on });
  }
  const { published, left } = board.publishPlanDrafts(plan.project_id, plan.id, blocked);
  const time = nowSecond();
  const approved = left.length === 0;
  if (approved) setPlanApproved(db, plan.id, time);
  const next = withSwarmFields(db, updatePlan(db, plan.id, { status: approved ? "approved" : "ready", updated: time }));
  bus.emit({ type: "plan.changed", project_id: next.project_id, plan: next });
  return { plan: next, published, left };
}

export function discardPlan({ db, board, bus }: PlanOpsDeps, plan: Plan): PlanDiscardResult {
  if (plan.status === "running") throw new BoardError("conflict", "сначала остановите планирование");
  if (plan.status !== "ready" && plan.status !== "failed" && plan.status !== "stopped") {
    throw new BoardError("conflict", `План №${plan.id} в состоянии «${plan.status}» — отклонять нечего`);
  }
  const deleted = board.removePlanDrafts(plan.project_id, plan.id);
  const next = updatePlan(db, plan.id, { status: "discarded", updated: nowSecond() });
  bus.emit({ type: "plan.changed", project_id: next.project_id, plan: next });
  if (closePlanQuestions(db, { planId: plan.id }) > 0) bus.emit({ type: "kb.changed", project_id: plan.project_id, page_id: null });
  return { plan: next, deleted };
}
