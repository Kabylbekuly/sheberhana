import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MAX_RUNNING_PLANS, connectionAllowed, engineProvider } from "@sheberhana/shared";
import type { Agent, CreatePlan, KbDraftRequest, KbFillEstimate, KbFillRequest, Plan, PlanKind, Project } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getModelByKey, listActiveAgents } from "../db/agents.ts";
import { getRoleByKey } from "../db/roles.ts";
import { getPlan, insertPlan, listPlansByStatus, runningPlans, updatePlan } from "../db/plans.ts";
import { getProject } from "../db/projects.ts";
import { getProjectRouting, getRouting } from "../db/routing.ts";
import { finishRun, getRun } from "../db/runs.ts";
import { listTasks } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { kbDraftPrompt } from "../kb/draft.ts";
import { fillInfo, setPlanFill } from "./fill-store.ts";
import { exportKb } from "../kb/export.ts";
import type { KbExport } from "../kb/export.ts";
import { KB_PROPOSALS_DIR } from "../kb/proposals.ts";
import { chooseModel } from "../routing/choose.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { agentInstruction } from "../runner/worker.ts";
import { pickFreeEngine, pickLeadAgent, withSkipped } from "./lead-pick.ts";
import type { LeadPick } from "./lead-pick.ts";
import { runLead } from "./lead-run.ts";
import { DEFAULT_MAX_TURNS, LEAD, background, gitState, message } from "./planner-collect.ts";
import type { Active, PlanCtx } from "./planner-collect.ts";
import { KB_KNOWLEDGE_DIR, estimateKbFill, startKbFill } from "./planner-kb-fill.ts";
import type { KbFillCtx } from "./planner-kb-fill.ts";
import { setPlanParallel, withSwarmFields } from "./swarm-store.ts";
import { accuracyBlock, estimatesReport } from "./estimates.ts";
import { taskDecisionsBlock } from "../decisions/prompt.ts";

/** Принятые решения проекта для задания планировщика; сбой чтения — без блока, планирование идёт. */
const planDecisions = (db: DatabaseSync, projectId: number) => taskDecisionsBlock(db, projectId, null, (m) => console.error(`планировщик: ${m}`));
import { boardDigest, leadPrompt, nextSprint, quickTaskPrompt, taskTemplate } from "./prompt.ts";

// Планирование: lead по цели владельца пишет файлы задач в папку плана, из них — черновики на доске.
// Запуск lead учитывается как обычный запуск (runs, usage, лог, события run.*), но без задачи.

export interface PlannerDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: Record<string, EngineAdapter>;
  /** Папка планов (`<SHEBERHANA_HOME>/plans`): у каждого плана своя `<plansDir>/<id>`. */
  plansDir: string;
  /** Папка логов запусков; нет — лог не пишется. */
  logsDir?: string;
}

export const RESTARTED = "сервис был перезапущен во время планирования";
export { KB_FILL_PARALLEL, KB_KNOWLEDGE_DIR } from "./planner-kb-fill.ts";
export { flatPlanError } from "./planner-collect.ts";

/** Ключ роли, агент которой запускает быструю задачу. */
export const TECHLEAD_ROLE = "techlead";

/** Отказ при пределе идущих планов проекта: называет все идущие. */
function busyPlansError(plans: Plan[]): BoardError {
  const n = plans.length;
  const dec = n % 10;
  const hun = n % 100;
  const word = dec >= 2 && dec <= 4 && (hun < 12 || hun > 14) ? "плана" : "планов";
  return new BoardError("conflict", `в проекте уже идут ${n} ${word} (${plans.map((p) => `№${p.id}`).join(", ")})`);
}

/** Запрос быстрой задачи (как QuickTaskSchema в @sheberhana/shared/plan.ts, уже проверенный). */
export interface QuickTaskRequest {
  text: string;
  engine?: string | undefined;
  model?: string | undefined;
  /** Рой: больше 1 — подзадачи делают столько исполнителей одновременно. */
  parallel?: number | undefined;
}

/** Запрос плана из итога чата оркестра. */
export interface OrchestraPlanRequest {
  goal: string;
  /** Исполнителей роя одновременно; по умолчанию 2. */
  parallel?: number | undefined;
  /** Задание техлиду: папка плана, спринт и выгрузка базы знаний известны только планировщику. */
  prompt: (o: { project: Project; dir: string; sprint: number; kb: { dir: string; toc: string } | null }) => string;
}

export function createPlanner(deps: PlannerDeps) {
  const { db, board, bus, engines, plansDir } = deps;
  const active = new Map<number, Active>();

  const planDir = (planId: number) => path.join(plansDir, String(planId));
  const emitPlan = (plan: Plan) => bus.emit({ type: "plan.changed", project_id: plan.project_id, plan });
  const ctx: PlanCtx = { deps, planDir, emitPlan };
  const fillCtx: KbFillCtx = { ...ctx, pickEngine, pickModel, active };

  // восстановление: после перезапуска сервиса идущих планов нет
  for (const plan of listPlansByStatus(db, ["running"])) {
    const time = nowSecond();
    if (plan.run_id !== null) {
      const run = getRun(db, plan.run_id);
      if (run && run.status === "running") finishRun(db, run.id, { finished: time, status: "error", exit_code: null, seconds: 0 });
    }
    if (plan.kind === "kb_fill") {
      // у «Наполнить базу» запусков несколько: закрыть все идущие и пометить незаконченные разделы
      const sections = fillInfo(db, plan.id).sections.map((s) => {
        if (s.run_id !== null) {
          const run = getRun(db, s.run_id);
          if (run && run.status === "running") finishRun(db, run.id, { finished: time, status: "error", exit_code: null, seconds: 0 });
        }
        return s.status === "running" || s.status === "pending" ? { ...s, status: "stopped" as const } : s;
      });
      setPlanFill(db, plan.id, sections);
    }
    const error = plan.error ? `${RESTARTED}\n${plan.error}` : RESTARTED;
    emitPlan(updatePlan(db, plan.id, { status: "failed", error, updated: time }));
  }

  function pickEngine(pid: number, wanted?: string): string {
    if (wanted !== undefined) {
      if (!Object.hasOwn(engines, wanted)) throw new BoardError("bad_request", `Движка ${wanted} нет в сервисе`);
      return wanted;
    }
    for (const rule of [getProjectRouting(db, pid).rules.hard, getRouting(db).rules.hard]) {
      if (rule && Object.hasOwn(engines, rule.engine)) return rule.engine;
    }
    if (Object.hasOwn(engines, "claude")) return "claude";
    const first = Object.keys(engines)[0];
    if (first === undefined) throw new BoardError("bad_request", "В сервисе нет ни одного движка");
    return first;
  }

  function pickModel(pid: number, engine: string, wanted?: string): ModelChoice {
    if (wanted !== undefined) {
      const m = getModelByKey(db, engineProvider(engine), wanted);
      if (!m) throw new BoardError("bad_request", `Модели ${wanted} для движка ${engine} нет в каталоге`);
      const deny = connectionAllowed(m.connection, engine, wanted);
      if (deny) throw new BoardError("bad_request", deny);
    }
    const task: { engine: string; model?: string } = { engine };
    if (wanted !== undefined) task.model = wanted;
    const choice = chooseModel({
      task,
      runnerEngine: engine,
      base: "hard",
      level: "hard",
      project: getProjectRouting(db, pid).rules,
      global: getRouting(db).rules,
    });
    if (wanted !== undefined) return { ...choice, reason: `модель из запроса: ${wanted}` };
    return choice;
  }

  /** Нарезка задач по цели владельца (план вида tasks). */
  function start(projectId: number, data: CreatePlan): Promise<Plan> {
    return launch(
      projectId,
      { kind: "tasks", goal: data.goal, engine: data.engine, model: data.model, maxTurns: data.max_turns },
      async ({ project, dir, kb }) => {
        const tasks = listTasks(db, projectId);
        const sprint = nextSprint(tasks);
        await fs.writeFile(path.join(dir, "BOARD.md"), boardDigest(tasks));
        // любая работа больше одной задачи — родитель и подзадачи: в образце есть строка parent
        await fs.writeFile(path.join(dir, "TEMPLATE.md"), taskTemplate({ sprint, check: project.check, parent: true }));
        return leadPrompt({
          goal: data.goal,
          project,
          planDir: dir,
          sprint,
          kb: kb ? { dir: kb.dir, toc: kb.toc } : null,
          kbOutDir: path.join(dir, KB_PROPOSALS_DIR),
          accuracy: accuracyBlock(estimatesReport(db, projectId)),
          decisions: planDecisions(db, projectId),
        });
      },
    );
  }

  /** Агент-техлид: первый по id агент с ролью techlead; нет роли или агента — undefined. */
  function techleadAgent(): LeadPick {
    const role = getRoleByKey(db, TECHLEAD_ROLE);
    if (!role) return { skipped: [] };
    return pickLeadAgent(db, listActiveAgents(db).filter((a) => a.role_id === role.id));
  }

  /**
   * Быстрая задача (план вида task): текст владельца → одна главная задача и её подзадачи.
   * Движок и модель не переданы — запускает агент-техлид (его движок, модель и инструкция); нет такого — как обычное планирование.
   */
  function startQuickTask(projectId: number, data: QuickTaskRequest): Promise<Plan> {
    const { agent, skipped } = data.engine === undefined && data.model === undefined ? techleadAgent() : { agent: undefined, skipped: [] };
    const instruction = agent ? agentInstruction(db, agent) : "";
    return launch(
      projectId,
      {
        kind: "task",
        goal: data.text,
        engine: agent ? agent.engine : data.engine,
        model: agent ? agent.model : data.model,
        agent,
        skipped,
        parallel: data.parallel,
      },
      async ({ project, dir, kb }) => {
        const tasks = listTasks(db, projectId);
        const sprint = nextSprint(tasks);
        await fs.writeFile(path.join(dir, "BOARD.md"), boardDigest(tasks));
        await fs.writeFile(path.join(dir, "TEMPLATE.md"), taskTemplate({ sprint, check: project.check, parent: true }));
        return quickTaskPrompt({
          text: data.text,
          project,
          planDir: dir,
          sprint,
          kb: kb ? { dir: kb.dir, toc: kb.toc } : null,
          kbOutDir: path.join(dir, KB_PROPOSALS_DIR),
          instruction,
          accuracy: accuracyBlock(estimatesReport(db, projectId)),
          decisions: planDecisions(db, projectId),
          ...(data.parallel !== undefined ? { parallel: data.parallel } : {}),
        });
      },
    );
  }

  /**
   * План из итога чата оркестра: тот же путь, что у быстрой задачи (вид task, техлид, BOARD.md, TEMPLATE.md с parent),
   * `parallel` по умолчанию 2; задание строит `req.prompt`.
   */
  function startOrchestraPlan(projectId: number, req: OrchestraPlanRequest): Promise<Plan> {
    const { agent, skipped } = techleadAgent();
    const instruction = agent ? agentInstruction(db, agent) : "";
    const parallel = req.parallel ?? 2;
    return launch(
      projectId,
      { kind: "task", goal: req.goal, engine: agent?.engine, model: agent?.model, agent, skipped, parallel },
      async ({ project, dir, kb }) => {
        const tasks = listTasks(db, projectId);
        const sprint = nextSprint(tasks);
        await fs.writeFile(path.join(dir, "BOARD.md"), boardDigest(tasks));
        await fs.writeFile(path.join(dir, "TEMPLATE.md"), taskTemplate({ sprint, check: project.check, parent: true }));
        await fs.mkdir(path.join(dir, "result"), { recursive: true });
        const text = req.prompt({ project, dir, sprint, kb: kb ? { dir: kb.dir, toc: kb.toc } : null });
        return instruction.trim() !== "" ? `${text}\nТВОЯ ИНСТРУКЦИЯ:\n${instruction.trim()}\n` : text;
      },
    );
  }

  /** Черновик базы знаний по идее владельца (план вида kb_draft): только предложения страниц и вопросы. */
  function startKbDraft(projectId: number, data: KbDraftRequest): Promise<Plan> {
    return launch(
      projectId,
      { kind: "kb_draft", goal: data.idea, engine: data.engine, model: data.model },
      async ({ project, dir, kb }) =>
        kbDraftPrompt({ idea: data.idea, project, planDir: dir, kb: kb ? { dir: kb.dir, toc: kb.toc } : null }),
    );
  }

  interface LaunchSpec {
    kind: PlanKind;
    goal: string;
    engine?: string | undefined;
    model?: string | undefined;
    maxTurns?: number | undefined;
    /** Агент, от имени которого идёт запуск (техлид быстрой задачи); нет — служебный lead. */
    agent?: Agent | undefined;
    /** Пары техлидов, пропущенные правилом сбоев. */
    skipped?: string[] | undefined;
    /** Рой (быстрая задача): исполнителей одновременно. */
    parallel?: number | undefined;
  }

  /** Подготовка папки под вид плана: выгрузка базы уже сделана; вернуть задание lead. */
  type Prepare = (o: { project: Project; dir: string; kb: KbExport | null }) => Promise<string>;

  /** План проекта с той же целью (trim, без учёта регистра) в статусе running/ready/approved. */
  function duplicatePlan(projectId: number, goal: string): Plan | undefined {
    const norm = (s: string): string => s.trim().toLowerCase();
    const want = norm(goal);
    return listPlansByStatus(db, ["running", "ready", "approved"], projectId)
      .sort((a, b) => a.id - b.id)
      .find((p) => norm(p.goal) === want);
  }

  async function launch(projectId: number, spec: LaunchSpec, prepare: Prepare): Promise<Plan> {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    if (project.archived) throw new BoardError("conflict", `Проект «${project.name}» отключён`);
    const dup = duplicatePlan(projectId, spec.goal);
    if (dup) throw new BoardError("conflict", `По этой цели уже есть план №${dup.id} (${dup.status})`);
    const busy = runningPlans(db, projectId);
    if (busy.length >= MAX_RUNNING_PLANS) throw busyPlansError(busy);
    let engine = pickEngine(projectId, spec.engine);
    const skipped = [...(spec.skipped ?? [])];
    // выбор владельца (engine в запросе) и агента правило не трогает; свободный выбор обходит отключённые пары
    if (spec.engine === undefined && !spec.agent) {
      const free = pickFreeEngine(db, Object.keys(engines), engine, (e) => pickModel(projectId, e).model);
      engine = free.engine;
      skipped.push(...free.skipped);
    }
    const adapter = engines[engine]!;
    let choice = pickModel(projectId, engine, spec.model);
    const agentName = spec.agent?.name ?? LEAD;
    if (spec.agent) {
      choice = {
        ...choice,
        reason: spec.model !== undefined ? `агент ${spec.agent.name}: модель ${spec.model}` : `агент ${spec.agent.name}: ${choice.reason}`,
      };
    }
    choice = { ...choice, reason: withSkipped(choice.reason, skipped) };
    const maxTurns = spec.maxTurns ?? DEFAULT_MAX_TURNS;

    let plan: Plan;
    try {
      plan = insertPlan(db, {
        project_id: projectId,
        goal: spec.goal,
        kind: spec.kind,
        engine,
        ...(choice.model ? { model: choice.model } : {}),
        max_turns: maxTurns,
        created: nowSecond(),
      });
    } catch (e) {
      const again = runningPlans(db, projectId);
      if (again.length >= MAX_RUNNING_PLANS) throw busyPlansError(again);
      throw e;
    }

    const dir = planDir(plan.id);
    const kbDir = path.join(dir, KB_KNOWLEDGE_DIR);
    let prompt: string;
    let kb: KbExport | null;
    try {
      if (spec.parallel !== undefined && spec.parallel > 1) setPlanParallel(db, plan.id, spec.parallel);
      await fs.mkdir(dir, { recursive: true });
      kb = await exportKb(db, projectId, kbDir);
      prompt = await prepare({ project, dir, kb });
    } catch (e) {
      try {
        emitPlan(updatePlan(db, plan.id, { status: "failed", error: `не удалось подготовить план: ${message(e)}`, updated: nowSecond() }));
      } catch {
        /* исходная ошибка важнее */
      }
      throw e;
    }

    const before = await gitState(project.path);
    const ctrl = new AbortController();
    let runId: number | null = null;
    const runPromise = runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: projectId,
        adapter,
        engine,
        ...(choice.model ? { model: choice.model } : {}),
        agent: agentName,
        ...(spec.agent ? { agent_id: spec.agent.id } : {}),
        ...(choice.level ? { complexity: choice.level } : {}),
        model_source: choice.source,
        model_reason: choice.reason,
        logLabel: `план №${plan.id}`,
        cwd: project.path,
        outDir: dir,
        ...(kb ? { kbDir: kb.dir } : {}),
        prompt,
        maxTurns,
        mainBranch: project.main_branch,
        allowedCommands: [],
        signal: ctrl.signal,
        onStart(run) {
          runId = run.id;
          plan = updatePlan(db, plan.id, { run_id: run.id, updated: nowSecond() });
        },
      },
    );
    emitPlan(plan);

    const planId = plan.id;
    const done = background(ctx, plan, project, before, runId, runPromise).finally(() => {
      active.delete(planId);
    });
    active.set(planId, { ctrl, done });
    return withSwarmFields(db, plan);
  }

  async function stop(projectId: number, planId: number): Promise<Plan> {
    const plan = getPlan(db, planId);
    if (!plan || plan.project_id !== projectId) throw new BoardError("not_found", `План ${planId} не найден`);
    if (plan.status !== "running") throw new BoardError("conflict", `План №${planId} не идёт — останавливать нечего`);
    const a = active.get(planId);
    if (a) {
      a.ctrl.abort();
      await a.done;
    } else {
      // идёт в базе, но не у этого сервиса — закрыть без движка
      emitPlan(updatePlan(db, planId, { status: "stopped", updated: nowSecond() }));
    }
    return getPlan(db, planId)!;
  }

  async function idle(): Promise<void> {
    while (active.size > 0) {
      await Promise.all([...active.values()].map((a) => a.done));
    }
  }

  async function stopAll(): Promise<void> {
    for (const a of active.values()) a.ctrl.abort();
    await idle();
  }

  return {
    start,
    startKbDraft,
    /** «Наполнить базу» (план вида kb_fill) — см. planner-kb-fill.ts. */
    startKbFill: (projectId: number, data: KbFillRequest): Promise<Plan> => startKbFill(fillCtx, projectId, data),
    /** Цена «Наполнить базу» до запуска. */
    estimateKbFill: (projectId: number, o: { sections: number; engine?: string | undefined; model?: string | undefined }): KbFillEstimate =>
      estimateKbFill(fillCtx, projectId, o),
    startQuickTask,
    startOrchestraPlan,
    stop,
    stopAll,
    idle,
    planDir,
  };
}

export type Planner = ReturnType<typeof createPlanner>;
