import path from "node:path";
import type { Plan, PlanFileError, Project } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { chainModeOf } from "../core/rules.ts";
import { getProject } from "../db/projects.ts";
import { updatePlan } from "../db/plans.ts";
import type { PlanPatch } from "../db/plans.ts";
import { finishRun, getRun } from "../db/runs.ts";
import { gitOk } from "../git/exec.ts";
import { KB_PROPOSALS_DIR, collectKbProposals } from "../kb/proposals.ts";
import { questionsFromText } from "../kb/questions.ts";
import { orderByDeps, quickTaskShape } from "./checks.ts";
import { readPlanDir } from "./files.ts";
import type { LeadRunResult } from "./lead-run.ts";
import type { PlannerDeps } from "./planner.ts";
import { planTitle, summaryWithoutTitle } from "./title.ts";

// Итог запуска lead: черновики задач и страниц из папки плана, запись плана. Общие помощники планировщика.

export const LEAD = "lead";
export const DEFAULT_MAX_TURNS = 120;

/** Идущий план этого сервиса: остановка и ожидание конца. */
export interface Active {
  ctrl: AbortController;
  done: Promise<void>;
}

/** Общее у частей планировщика: зависимости, папка плана и событие об изменении плана. */
export interface PlanCtx {
  deps: PlannerDeps;
  planDir: (planId: number) => string;
  emitPlan: (plan: Plan) => void;
}

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Состояние репозитория (`git status --porcelain`); не git или ошибка — null. */
export async function gitState(repo: string): Promise<string | null> {
  try {
    return (await gitOk(repo, ["status", "--porcelain"])).stdout;
  } catch {
    return null;
  }
}

/** Строки, которые появились или пропали между двумя снимками `git status --porcelain`. */
export function changedLines(before: string, after: string): string[] {
  const a = new Set(before.split("\n").filter((l) => l.trim() !== ""));
  const b = new Set(after.split("\n").filter((l) => l.trim() !== ""));
  const out: string[] = [];
  for (const l of b) if (!a.has(l)) out.push(l.trim());
  for (const l of a) if (!b.has(l)) out.push(l.trim());
  return out;
}

/**
 * План lead (вид tasks) — плоский список: несколько задач без родителя и без подзадач в плане. Любая работа больше
 * одной задачи — большая задача (родитель) и подзадачи; одна задача без подзадач — можно. null — план годится.
 */
export function flatPlanError(tasks: { id: string; parent_id?: string | undefined }[]): string | null {
  if (tasks.length < 2) return null;
  const parents = new Set(tasks.map((t) => t.parent_id).filter((p) => p !== undefined));
  const flat = tasks.filter((t) => t.parent_id === undefined && !parents.has(t.id)).map((t) => t.id).sort();
  if (flat.length < 2) return null;
  return `план — плоский список: ${flat.length} задач без родителя и без подзадач (${flat.join(", ")}). Работа больше одной задачи заводится как большая задача — родитель без поля parent — и её подзадачи с полем parent: <ID родителя>; несвязанные работы — разные родители`;
}

/** Черновики из папки плана: итог для updatePlan. */
export async function collect(ctx: PlanCtx, plan: Plan, out: LeadRunResult): Promise<Omit<PlanPatch, "updated">> {
  const { db, board } = ctx.deps;
  const dir = ctx.planDir(plan.id);
  const read = await readPlanDir(dir);
  const draft = plan.kind === "kb_draft";
  // у черновика базы знаний задач нет: файлы задач в папке плана игнорируются
  const fileErrors: PlanFileError[] = draft ? [] : [...read.errors];
  const errors: string[] = [];
  // задачи без parent — раньше подзадач: родитель должен быть на доске до них
  let toCreate = draft ? [] : [...read.tasks.filter((t) => t.data.parent_id === undefined), ...read.tasks.filter((t) => t.data.parent_id !== undefined)];
  if (plan.kind === "task") {
    const shape = quickTaskShape(read.tasks.map((t) => ({ ...t, id: t.data.id, parent_id: t.data.parent_id })));
    if ("errors" in shape) {
      errors.push(...shape.errors.map((e) => `быстрая задача не собрана: ${e}`));
      toCreate = [];
    } else {
      toCreate = [shape.main, ...orderByDeps(shape.subtasks.map((t) => ({ ...t, depends_on: t.data.depends_on ?? [] })))];
    }
  }
  // большая задача — единица работы режима цепочки: там плоский список из нескольких задач не принимается
  // (проект читаем до правила: чтение заполняет флаг chain_mode)
  if (plan.kind === "tasks" && getProject(db, plan.project_id) !== undefined && chainModeOf(plan.project_id)) {
    const flat = flatPlanError(read.tasks.map((t) => ({ id: t.data.id, parent_id: t.data.parent_id })));
    if (flat !== null) {
      errors.push(flat);
      toCreate = [];
    }
  }
  let created = 0;
  let mainMissing: string | null = null;
  for (const t of toCreate) {
    if (mainMissing !== null && t.data.parent_id === mainMissing) {
      fileErrors.push({ file: t.file, text: `не создана: главная задача ${mainMissing} не попала на доску` });
      continue;
    }
    try {
      board.create(plan.project_id, t.data, { planId: plan.id });
      created++;
    } catch (e) {
      if (plan.kind === "task" && t.data.parent_id === undefined) mainMissing = t.data.id;
      if (e instanceof BoardError && e.code === "conflict") fileErrors.push({ file: t.file, text: `ID ${t.data.id} уже занят в проекте` });
      else fileErrors.push({ file: t.file, text: message(e) });
    }
  }
  if (mainMissing !== null) errors.push(`главная задача ${mainMissing} не создана — подзадачи без неё не заводятся`);
  const kb = await collectKbProposals(db, plan, path.join(dir, KB_PROPOSALS_DIR));
  fileErrors.push(...kb.errors);
  try {
    questionsFromText(db, plan.project_id, plan.id, read.questions, LEAD);
  } catch (e) {
    fileErrors.push({ file: "QUESTIONS.md", text: `вопросы не записаны: ${message(e)}` });
  }
  const empty = draft ? kb.created.length === 0 : created === 0;
  if (empty && errors.length === 0) errors.push(draft ? "lead не предложил ни одной страницы" : "lead не создал ни одной задачи");
  if (out.usage && out.usage.status !== "ok") {
    errors.push(`lead остановился раньше времени (${out.usage.status}) — план может быть неполным`);
  }
  return {
    status: empty ? "failed" : "ready",
    title: planTitle(read.summary, plan.goal, plan.id),
    summary: summaryWithoutTitle(read.summary),
    questions: read.questions,
    file_errors: fileErrors,
    error: errors.join("\n"),
  };
}

/** Ожидание запуска lead и запись итога плана; план не остаётся running ни при какой ошибке. */
export async function background(
  ctx: PlanCtx,
  plan: Plan,
  project: Project,
  before: string | null,
  runId: number | null,
  runPromise: Promise<LeadRunResult>,
): Promise<void> {
  const { db, bus } = ctx.deps;
  let patch: Omit<PlanPatch, "updated">;
  const warnings: string[] = [];
  try {
    const out = await runPromise;
    const after = await gitState(project.path);
    if (before !== null && after !== null && before !== after) {
      const lines = changedLines(before, after);
      warnings.push(`lead изменил файлы репозитория: ${lines.length > 0 ? lines.join(", ") : "состояние git status изменилось"}`);
    }
    if (out.outcome === "stopped") {
      patch = { status: "stopped", error: "" };
    } else if (!out.usage) {
      const why = out.endError || `движок ${out.run.engine} не ответил (код ${out.exitCode ?? "—"})`;
      patch = { status: "failed", error: why };
    } else {
      patch = await collect(ctx, plan, out);
    }
  } catch (e) {
    patch = { status: "failed", error: message(e) };
    // запуск не должен остаться running
    if (runId !== null) {
      try {
        const r = getRun(db, runId);
        if (r && r.status === "running") {
          const fin = finishRun(db, runId, { finished: nowSecond(), status: "error", exit_code: null, seconds: 0 });
          bus.emit({ type: "run.finished", run: fin, usage: null });
        }
      } catch {
        /* план важнее */
      }
    }
  }
  const error = [patch.error ?? "", ...warnings].filter((s) => s !== "").join("\n");
  try {
    ctx.emitPlan(updatePlan(db, plan.id, { ...patch, error, updated: nowSecond() }));
  } catch (e) {
    // последняя попытка не оставить план в running
    try {
      ctx.emitPlan(updatePlan(db, plan.id, { status: "failed", error: message(e), updated: nowSecond() }));
    } catch {
      /* база недоступна — восстановление при следующем запуске */
    }
  }
}
