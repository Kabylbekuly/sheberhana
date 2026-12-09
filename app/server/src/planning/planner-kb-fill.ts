import fs from "node:fs/promises";
import path from "node:path";
import { MAX_RUNNING_PLANS, kbFillSection } from "@sheberhana/shared";
import type {
  KbFillEstimate,
  KbFillRequest,
  KbFillSection,
  KbFillSectionState,
  KbFillSectionStatus,
  Plan,
  PlanFileError,
  Project,
} from "@sheberhana/shared";
import { fmtUsd } from "../core/budget.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getRoleByKey } from "../db/roles.ts";
import { getPlan, insertPlan, runningPlans, updatePlan } from "../db/plans.ts";
import type { PlanPatch } from "../db/plans.ts";
import { getProject } from "../db/projects.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { estimateKbFill as estimateFillCost, kbFillPrompt } from "../kb/fill.ts";
import { exportKb } from "../kb/export.ts";
import type { KbExport } from "../kb/export.ts";
import { KB_PROPOSALS_DIR, collectKbProposals } from "../kb/proposals.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { initPlanFill, setPlanFill, withFillFields } from "./fill-store.ts";
import { runLead } from "./lead-run.ts";
import { DEFAULT_MAX_TURNS, changedLines, gitState, message } from "./planner-collect.ts";
import type { Active, PlanCtx } from "./planner-collect.ts";
import { withSwarmFields } from "./swarm-store.ts";

// «Наполнить базу» (план вида kb_fill): по разделу — запуск роли, итог — предложения страниц с ролью.

/** Выгрузка базы знаний для lead в папке плана (только чтение); предложения — в `KB_PROPOSALS_DIR`. */
export const KB_KNOWLEDGE_DIR = "knowledge";

/** «Наполнить базу»: ролевых запусков одновременно. */
export const KB_FILL_PARALLEL = 2;

/** Отказ при пределе идущих планов проекта: называет все идущие (то же правило, что у planner.ts). */
function busyPlansError(plans: Plan[]): BoardError {
  const n = plans.length;
  const dec = n % 10;
  const hun = n % 100;
  const word = dec >= 2 && dec <= 4 && (hun < 12 || hun > 14) ? "плана" : "планов";
  return new BoardError("conflict", `в проекте уже идут ${n} ${word} (${plans.map((p) => `№${p.id}`).join(", ")})`);
}

const FILL_STATUS_LABEL: Record<KbFillSectionStatus, string> = {
  pending: "ждёт",
  running: "идёт",
  done: "готово",
  failed: "не удалось",
  skipped: "не запущен: потолок расхода",
  stopped: "остановлен",
};

/** Контекст наполнения: общий контекст планировщика, выбор движка и модели, идущие планы сервиса. */
export interface KbFillCtx extends PlanCtx {
  pickEngine: (pid: number, wanted?: string) => string;
  pickModel: (pid: number, engine: string, wanted?: string) => ModelChoice;
  active: Map<number, Active>;
}

/** Цена «Наполнить базу» до запуска: тот же выбор движка и модели, что у запуска. */
export function estimateKbFill(
  ctx: KbFillCtx,
  projectId: number,
  o: { sections: number; engine?: string | undefined; model?: string | undefined },
): KbFillEstimate {
  const { db } = ctx.deps;
  const project = getProject(db, projectId);
  if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  const engine = ctx.pickEngine(projectId, o.engine);
  const choice = ctx.pickModel(projectId, engine, o.model);
  return estimateFillCost(db, {
    engine,
    model: choice.model ?? null,
    sections: o.sections,
    default_budget_usd: project.default_budget_usd ?? null,
  });
}

/**
 * «Наполнить базу» (план вида kb_fill): по разделу — один запуск роли, не больше KB_FILL_PARALLEL одновременно.
 * Потолок расхода — из запроса, иначе default_budget_usd проекта; исчерпан — оставшиеся разделы не запускаются,
 * план останавливается с причиной. Итог — предложения страниц с ролью; репозиторий только читается.
 */
export async function startKbFill(ctx: KbFillCtx, projectId: number, data: KbFillRequest): Promise<Plan> {
  const { db, engines } = ctx.deps;
  const project = getProject(db, projectId);
  if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  if (project.archived) throw new BoardError("conflict", `Проект «${project.name}» отключён`);
  const busy = runningPlans(db, projectId);
  if (busy.length >= MAX_RUNNING_PLANS) throw busyPlansError(busy);
  const engine = ctx.pickEngine(projectId, data.engine);
  const adapter = engines[engine]!;
  const choice = ctx.pickModel(projectId, engine, data.model);
  const sections = data.sections.map(kbFillSection);
  const budget = data.budget_usd ?? project.default_budget_usd ?? null;

  let plan: Plan;
  try {
    plan = insertPlan(db, {
      project_id: projectId,
      goal: `Наполнить базу знаний: ${sections.map((s) => s.title).join(", ")}`,
      kind: "kb_fill",
      engine,
      ...(choice.model ? { model: choice.model } : {}),
      max_turns: DEFAULT_MAX_TURNS,
      created: nowSecond(),
    });
  } catch (e) {
    const again = runningPlans(db, projectId);
    if (again.length >= MAX_RUNNING_PLANS) throw busyPlansError(again);
    throw e;
  }
  const state: KbFillSectionState[] = sections.map((s) => ({
    key: s.key,
    role: s.role,
    status: "pending",
    run_id: null,
    cost_usd: 0,
    proposals: 0,
    error: "",
  }));
  const dir = ctx.planDir(plan.id);
  let kb: KbExport | null;
  try {
    initPlanFill(db, plan.id, budget, state);
    await fs.mkdir(dir, { recursive: true });
    kb = await exportKb(db, projectId, path.join(dir, KB_KNOWLEDGE_DIR));
  } catch (e) {
    try {
      ctx.emitPlan(updatePlan(db, plan.id, { status: "failed", error: `не удалось подготовить план: ${message(e)}`, updated: nowSecond() }));
    } catch {
      /* исходная ошибка важнее */
    }
    throw e;
  }

  const before = await gitState(project.path);
  const ctrl = new AbortController();
  const planId = plan.id;
  const run: FillRun = { plan, project, before, adapter, engine, choice, sections, state, budget, kb, signal: ctrl.signal };
  const done = fillBackground(ctx, run).finally(() => {
    ctx.active.delete(planId);
  });
  ctx.active.set(planId, { ctrl, done });
  const fresh = withFillFields(db, getPlan(db, planId)!);
  ctx.emitPlan(fresh);
  return withSwarmFields(db, fresh);
}

interface FillRun {
  plan: Plan;
  project: Project;
  before: string | null;
  adapter: EngineAdapter;
  engine: string;
  choice: ModelChoice;
  sections: KbFillSection[];
  state: KbFillSectionState[];
  budget: number | null;
  kb: KbExport | null;
  signal: AbortSignal;
}

async function fillBackground(ctx: KbFillCtx, r: FillRun): Promise<void> {
  const { db, bus, logsDir } = ctx.deps;
  const emitPlan = ctx.emitPlan;
  const { plan, project, sections, state, budget, signal } = r;
  const dir = ctx.planDir(plan.id);
  const fileErrors: PlanFileError[] = [];
  let spent = 0;
  let budgetHit = false;
  let next = 0;
  let firstRun = plan.run_id;

  const save = () => {
    try {
      setPlanFill(db, plan.id, state);
      const p = getPlan(db, plan.id);
      if (p) emitPlan(withFillFields(db, p));
    } catch {
      /* состояние разделов — не повод ронять план */
    }
  };

  async function runSection(i: number): Promise<void> {
    const section = sections[i]!;
    const st = state[i]!;
    st.status = "running";
    save();
    try {
      const secDir = path.join(dir, section.key);
      await fs.mkdir(path.join(secDir, KB_PROPOSALS_DIR), { recursive: true });
      const prompt = kbFillPrompt({
        section,
        project,
        outDir: secDir,
        kb: r.kb ? { dir: r.kb.dir, toc: r.kb.toc } : null,
        instruction: getRoleByKey(db, section.role)?.instruction ?? "",
      });
      const out = await runLead(
        { db, bus, ...(logsDir !== undefined ? { logsDir } : {}) },
        {
          project_id: plan.project_id,
          adapter: r.adapter,
          engine: r.engine,
          ...(r.choice.model ? { model: r.choice.model } : {}),
          agent: section.role,
          ...(r.choice.level ? { complexity: r.choice.level } : {}),
          model_source: r.choice.source,
          model_reason: r.choice.reason,
          logLabel: `план №${plan.id} · ${section.title}`,
          cwd: project.path,
          outDir: secDir,
          ...(r.kb ? { kbDir: r.kb.dir } : {}),
          prompt,
          maxTurns: plan.max_turns,
          mainBranch: project.main_branch,
          allowedCommands: [],
          signal,
          onStart(run) {
            st.run_id = run.id;
            if (firstRun === null) {
              firstRun = run.id;
              updatePlan(db, plan.id, { run_id: run.id, updated: nowSecond() });
            }
          },
        },
      );
      const cost = out.usage?.cost_usd ?? 0;
      st.cost_usd = cost;
      spent += cost;
      if (out.outcome === "stopped") {
        st.status = "stopped";
        return;
      }
      if (!out.usage) {
        st.status = "failed";
        st.error = out.endError || `движок ${out.run.engine} не ответил (код ${out.exitCode ?? "—"})`;
        return;
      }
      const kb = await collectKbProposals(db, plan, path.join(secDir, KB_PROPOSALS_DIR), {
        role: section.role,
        prefix: `${section.key}/${KB_PROPOSALS_DIR}`,
      });
      fileErrors.push(...kb.errors);
      st.proposals = kb.created.length;
      const notes: string[] = [];
      if (kb.created.length === 0) notes.push("роль не предложила ни одной страницы");
      if (out.usage.status !== "ok") notes.push(`роль остановилась раньше времени (${out.usage.status})`);
      st.status = kb.created.length > 0 ? "done" : "failed";
      st.error = notes.join("; ");
    } catch (e) {
      st.status = "failed";
      st.error = message(e);
    } finally {
      save();
    }
  }

  async function worker(): Promise<void> {
    for (;;) {
      if (signal.aborted) return;
      if (next >= sections.length) return;
      if (budget !== null && spent >= budget) {
        budgetHit = true;
        return;
      }
      const i = next++;
      await runSection(i);
    }
  }

  let patch: Omit<PlanPatch, "updated">;
  try {
    await Promise.all(Array.from({ length: Math.min(KB_FILL_PARALLEL, sections.length) }, () => worker()));
    for (const st of state) {
      if (st.status === "pending") st.status = signal.aborted ? "stopped" : "skipped";
    }
    const skipped = sections.filter((_, i) => state[i]!.status === "skipped");
    const errors: string[] = [];
    if (budgetHit && skipped.length > 0) {
      errors.push(
        `потолок расхода плана $${fmtUsd(budget!)} исчерпан (потрачено $${fmtUsd(spent)}) — не запущены разделы: ${skipped.map((s) => `«${s.title}»`).join(", ")}`,
      );
    }
    sections.forEach((s, i) => {
      const st = state[i]!;
      if (st.error !== "") errors.push(`«${s.title}» (${s.role}): ${st.error}`);
    });
    const after = await gitState(project.path);
    if (r.before !== null && after !== null && r.before !== after) {
      const lines = changedLines(r.before, after);
      errors.push(`роли изменили файлы репозитория: ${lines.length > 0 ? lines.join(", ") : "состояние git status изменилось"}`);
    }
    const proposals = state.reduce((n, st) => n + st.proposals, 0);
    const status = signal.aborted || (budgetHit && skipped.length > 0) ? "stopped" : proposals > 0 ? "ready" : "failed";
    if (status === "failed" && proposals === 0 && !errors.some((e) => e.includes("ни одной страницы"))) {
      errors.unshift("роли не предложили ни одной страницы");
    }
    setPlanFill(db, plan.id, state);
    patch = {
      status,
      summary: sections
        .map((s, i) => {
          const st = state[i]!;
          return `- ${s.title} (${s.role}): ${FILL_STATUS_LABEL[st.status]}, предложений ${st.proposals}, $${fmtUsd(st.cost_usd)}`;
        })
        .join("\n"),
      file_errors: fileErrors,
      error: errors.join("\n"),
    };
  } catch (e) {
    patch = { status: "failed", error: message(e) };
  }
  try {
    emitPlan(withFillFields(db, updatePlan(db, plan.id, { ...patch, updated: nowSecond() })));
  } catch (e) {
    try {
      emitPlan(updatePlan(db, plan.id, { status: "failed", error: message(e), updated: nowSecond() }));
    } catch {
      /* база недоступна — восстановление при следующем запуске */
    }
  }
}
