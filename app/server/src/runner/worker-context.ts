import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { SWARM_ASSEMBLE_SUFFIX } from "@sheberhana/shared";
import type { Agent, Project, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { attachmentsPromptBlock, copyAttachments } from "../core/attachments.ts";
import { renderTaskFile, withDod } from "../core/taskfile.ts";
import { workflowPromptBlock } from "../core/workflow.ts";
import { getProject } from "../db/projects.ts";
import { taskDecisionsBlock } from "../decisions/prompt.ts";
import { activeLimitHits } from "../db/quota.ts";
import { getRole } from "../db/roles.ts";
import { getCheckSlots } from "../db/settings.ts";
import { resumeAfterAnswer } from "../db/runs.ts";
import { getTask, getTaskDetail, listTasks } from "../db/tasks.ts";
import type { EngineAdapter, EngineJob, EngineRole } from "../engines/types.ts";
import { git } from "../git/exec.ts";
import { ensureTaskWorktree, taskFilePath, taskWorktree, worktreeHoldReason } from "../git/worktree.ts";
import { exportKb, kbPromptBlock } from "../kb/export.ts";
import { lessonsForScope } from "../kb/lessons.ts";
import { kbOutDir } from "../kb/upkeep.ts";
import { projectProfileBlock } from "../projects/profile.ts";
import { starsHelp, withStars } from "../ratings/stars.ts";
import { engineHit } from "./account-select.ts";
import { ChainBranchMissing, chainStartBranch } from "./chain.ts";
import { scopeMap } from "./context-slicer.ts";
import type { EngineRun } from "./worker-claim.ts";
import { createSession } from "./session.ts";
import { beforeRun, taskWorkflow } from "./worker-workflow.ts";
import { applyTrust } from "./trust-mode.ts";
import { reviewPrompt, workerPrompt } from "./worker-prompt.ts";
// задания исполнителя и проверяющего — в worker-prompt.ts (потолок строк этого файла); прежние импорты отсюда работают
export { reviewPrompt, workerPrompt } from "./worker-prompt.ts";
import { handoffBlock } from "./handoff.ts";
import type { WorkerOptions } from "./worker.ts";
import { agentStates } from "./agent-state.ts";

// Общий контекст исполнителя (состояние цикла) и подготовка запуска: рабочая копия, база знаний,
// вложения, файл задачи и задание движку.

export const STOPPED = "остановлен";

/** Остановка цикла исполнителя с причиной выхода. */
export class Stop {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

/** Пауза, которую прерывает отмена. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Состояние одного исполнителя на время его жизни; модули цикла читают и меняют его. */
export interface WorkerCtx {
  opts: WorkerOptions;
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  pid: number;
  name: string;
  area: string | undefined;
  signal: AbortSignal;
  agent: Agent | undefined;
  project: Project;
  repo: string;
  /** Задача, над которой исполнитель сейчас работает или которую проверяет. */
  current: string | null;
  idle: boolean;
  /** Ответы probe движков для выбора агента. */
  probes: Map<string, boolean>;
  /** Задачи, возвращённые из-за лимита движка: пока лимит действует, исполнитель их не берёт. */
  deferred: Map<string, string>;
  lastLimit: string;
  /** Сбоев старта подряд (на разных задачах); любой удачный старт обнуляет. */
  startFailures: number;
  state(extra?: { alive?: boolean; reason?: string }): void;
  setIdle(v: boolean): void;
  setTask(id: string | null): void;
  /** Настройки проекта, свежие из базы; проект удалён — последняя известная копия. */
  fresh(): Project;
  count(status: Task["status"]): number;
  /** Отказ движка целиком: другой свободный аккаунт (account-select.ts) отказ не считает; model — окна модели. */
  activeHit(engine: string, model?: string): ReturnType<typeof activeLimitHits>[number] | undefined;
}

export function createCtx(opts: WorkerOptions): WorkerCtx {
  const { db, board, bus, projectId: pid, name, area, signal, agent } = opts;
  const project = getProject(db, pid);
  if (!project) throw new Error(`Проект ${pid} не найден`);
  const ctx: WorkerCtx = {
    opts, db, board, bus, pid, name, area, signal, agent, project,
    repo: project.path,
    current: null,
    idle: false,
    probes: new Map(),
    deferred: new Map(),
    lastLimit: "",
    startFailures: 0,
    state(extra = {}) {
      const e: Extract<Parameters<EventBus["emit"]>[0], { type: "runner.state" }> = {
        type: "runner.state",
        project_id: pid,
        name,
        task_id: ctx.current,
        alive: extra.alive ?? true,
        idle: ctx.idle,
      };
      if (extra.reason !== undefined) e.reason = extra.reason;
      if (agent) {
        e.agent_id = agent.id;
        e.role = agent.role;
      }
      const snap = agentStates(bus).get(pid, name);
      if (snap) e.agent_state = snap;
      Object.assign(e, opts.memoryPause?.fields());
      bus.emit(e);
    },
    setIdle(v) {
      ctx.idle = v;
      opts.setIdle(v);
    },
    setTask(id) {
      ctx.current = id;
      agentStates(bus).clear(pid, name); // новая задача — прежнее состояние агента не переносится
      ctx.state();
    },
    fresh: () => getProject(db, pid) ?? project,
    count: (status) => listTasks(db, pid, { status: [status] }).length,
    activeHit: (engine, model) => engineHit(db, engine, model),
  };
  return ctx;
}

/** Сборочная подзадача роя («склеить и проверить целиком»): закрывается полной проверкой, без check_fast. */
export function isAssembleTask(task: Pick<Task, "id" | "parent_id">): boolean {
  return task.parent_id !== undefined && task.id === `${task.parent_id}${SWARM_ASSEMBLE_SUFFIX}`;
}

export { checkRunnable } from "./trust-mode.ts";

/** Команды исполнителя: команды проекта, затем агента, без повторов. */
export function agentCommands(project: string[], agent?: Agent): string[] {
  return [...new Set([...project, ...(agent?.allowed_commands ?? [])])];
}

/**
 * Инструкция агента для запуска: инструкция роли, затем своя инструкция агента через пустую строку.
 * Агент без роли (или роль удалена) — только своя инструкция, как до ролей.
 */
export function agentInstruction(db: DatabaseSync, agent: Agent): string {
  const own = agent.instruction?.trim() ?? "";
  const role = agent.role_id !== undefined ? getRole(db, agent.role_id) : undefined;
  const fromRole = role?.instruction.trim() ?? "";
  return [fromRole, own].filter(Boolean).join("\n\n");
}

/** Абзац с инструкцией агента в конце задания. */
function withInstruction(db: DatabaseSync, prompt: string, agent?: Agent): string {
  const text = agent ? agentInstruction(db, agent) : "";
  if (!agent || !text) return prompt;
  return `${prompt}\n\nИнструкция агента «${agent.name}»:\n${text}`;
}

function defaultWorkerHelp(job: EngineJob): string {
  const id = job.taskId ?? "";
  return [
    `Доска: команда sheber (note, hold, ask, expand-scope, discover, search, done). Перед сложной задачей поищи похожее: sheber search "слова из задачи".`,
    `По ходу работы пиши sheber note ${id} ${job.agent} "что сделано".`,
    `Нужен свободный соседний файл вне scope без паузы: sheber expand-scope <путь> --reason "зачем". Если файл занят другой задачей — доска откажет с причиной.`,
    `Нашёл побочный баг или доработку вне scope: sheber discover "<заголовок>" --scope <пути> --body "описание" — создаст новую задачу в текущем спринте, не прерывая текущую.`,
    `Закрыть задачу: sheber done ${id}. Поставить на паузу: sheber hold ${id} "конкретная причина".`,
  ].join("\n");
}

function defaultReviewHelp(job: EngineJob): string {
  const id = job.taskId ?? "";
  return [
    `Решение выносится ровно одной командой:`,
    `   одобрить: sheber approve ${id} ${job.agent} "коротко почему"`,
    `   вернуть автору: sheber reject ${id} ${job.agent} "что и где исправить" — конкретно: файл, место, что не так.`,
    ...starsHelp("sheber", id, job.agent),
  ].join("\n");
}

/**
 * Рабочая копия задачи от свежей основной ветки. Не удалось — задача на паузе, null.
 * Остановка во время подготовки — задача возвращается в new, бросается Stop.
 */
export async function prepareWorktree(ctx: WorkerCtx, id: string, proj: Project): Promise<{ wt: string; warn: string } | null> {
  const { db, board, pid, name, repo, signal, opts } = ctx;
  let warn = "", wt: string;
  try {
    const preparationStart = Date.now();
    const main = await chainStartBranch(db, proj, id); // режим цепочки — ветка task/<звено>, иначе основная
    const r = await ensureTaskWorktree(repo, id, {
      setup: proj.setup, base: main, signal, clone_paths: proj.clone_paths ?? [], log: opts.log,
    }).finally(() => opts.log(`подготовка рабочей копии: ${((Date.now() - preparationStart) / 1000).toFixed(2)} с`));
    if (r.stopped || signal.aborted) {
      if (getTask(db, pid, id)?.status === "work") board.release(pid, id, `исполнитель ${name} остановлен`);
      throw new Stop(STOPPED);
    }
    if (r.refreshed) board.note(pid, id, "sheber", `ветка обновлена от ${main} (было ${r.refreshed.behind} коммитов позади)`);
    if (r.conflict) {
      board.note(pid, id, "sheber", `в ветке конфликт с ${main}: ${r.conflict}`);
      warn = `ВНИМАНИЕ: в ветке конфликт с ${main} (${r.conflict}). Сначала разреши: git merge ${main}, поправь конфликтующие файлы, закоммить слияние — и только потом берись за задачу.`;
    }
    if (r.setupError) {
      // недонастроенную копию убираем: после снятия паузы setup (уже с исправленной командой) пройдёт заново
      await git(repo, ["worktree", "remove", "--force", r.path]);
      const reason = `не удалось подготовить рабочую копию: ${r.setupError.slice(0, 500)}. Исправь команду подготовки (setup) в настройках проекта и сними паузу`;
      board.hold(pid, id, reason, "auto"); opts.log(`${id}: ${reason}`);
      return null;
    }
    wt = r.path;
  } catch (e) {
    if (e instanceof Stop) throw e;
    const reason = e instanceof ChainBranchMissing ? e.message : worktreeHoldReason(taskWorktree(repo, id), e);
    board.hold(pid, id, reason, "auto"); opts.log(reason);
    return null;
  }
  // before_run вне try: его сбой — не «не удалось создать worktree»
  return (await beforeRun(ctx, id, wt, proj.main_branch)) ? { wt, warn } : null;
}
/** Файл задачи, сессия доски, выгрузка базы знаний и вложений, задание движку. */
export async function prepareJob(
  ctx: WorkerCtx,
  role: EngineRole,
  task: Task,
  wt: string,
  te: EngineRun,
  adapter: EngineAdapter,
  proj: Project,
  who: Agent | undefined,
  warn: string,
): Promise<{ job: EngineJob; taskFile: string }> {
  const { db, board, pid, name, repo, signal, opts } = ctx;
  const id = task.id;
  const taskFile = taskFilePath(repo, id);
  const detail = getTaskDetail(db, pid, id)!;
  await fs.mkdir(path.dirname(taskFile), { recursive: true });
  // уроки из прошлых возвратов по путям scope — только в задании исполнителю, не проверяющему
  const lessons = role === "worker" ? lessonsForScope(db, pid, detail.scope) : [];
  // правила процесса — из главной ветки; DoD исполнителю дописывается в «Критерии готовности» файла задачи
  const workflow = await taskWorkflow(ctx, id, proj.main_branch);
  const body = role === "worker" && workflow ? withDod(detail.body, workflow.done) : detail.body;
  await fs.writeFile(taskFile, renderTaskFile(detail, body, detail.events, { lessons }));

  const assemble = isAssembleTask(task);
  const base = createSession({
    db,
    board,
    projectId: pid,
    taskId: id,
    agent: name,
    taskFile,
    worktree: wt,
    check: detail.check,
    // сборочная подзадача роя проверяет всё целиком: полная проверка вместо быстрой и без потолка времени
    checkFast: assemble ? "" : (proj.check_fast ?? ""),
    ...(assemble ? { doneTimeoutMs: null } : {}),
    mainBranch: proj.main_branch,
    review: opts.review,
    checkLimit: (kind) => getCheckSlots(db, kind),
    ...(role === "worker" && opts.lenses ? { lenses: true } : {}),
  });
  // проверяющий может одобрить со звёздами: `sheber approve ID имя "текст" 4`
  const session = role === "reviewer" ? withStars(base, db, { project_id: pid, task_id: id, agent: name }) : base;
  const job: EngineJob = {
    role,
    agent: name,
    taskId: id,
    taskFile,
    cwd: wt,
    prompt: "",
    maxTurns: te.maxTurns,
    mainBranch: proj.main_branch,
    // как kit/engines/claude.sh: команды проекта — только исполнителю, проверяющий их не получает
    allowedCommands: role === "worker" ? agentCommands(proj.commands, who) : [],
    session,
    signal,
  };
  applyTrust(job, task, role);
  if (te.accountId) job.accountId = te.accountId;
  if (te.model) job.model = te.model;
  let kbBlock = "";
  try {
    // первыми — страницы, чьи источники пересекаются со scope задачи, и страницы роли агента
    const roleKey = who?.role_id !== undefined ? (getRole(db, who.role_id)?.key ?? null) : null;
    const kb = await exportKb(db, pid, path.join(path.dirname(taskFile), "kb", id), { scope: detail.scope, role: roleKey });
    if (kb) {
      job.kbDir = kb.dir;
      // исполнитель кладёт новые версии страниц своего раздела в kb-out; после влития их применит очередь слияния
      let kbOut: string | undefined;
      if (role === "worker") {
        kbOut = kbOutDir(repo, id);
        await fs.mkdir(kbOut, { recursive: true });
      }
      kbBlock = kbPromptBlock(kb, kbOut ? { kbOut } : {});
    }
  } catch (e) {
    opts.log(`${id}: не удалось выгрузить базу знаний: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (opts.filesDir) {
    try {
      const dir = path.join(path.dirname(taskFile), "files", id);
      const names = await copyAttachments(opts.filesDir, pid, id, dir);
      const block = attachmentsPromptBlock(dir, names);
      if (block) kbBlock = kbBlock ? `${block}\n${kbBlock}` : block;
    } catch (e) {
      opts.log(`${id}: не удалось выложить вложения: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // паспорт — свежий из базы: владелец мог поправить его, пока исполнитель работает
  const rulesBlock = workflow ? workflowPromptBlock(workflow) : "";
  // принятые решения по scope задачи и на весь проект (свободный scope — все) — рядом с «О проекте»; нет решений — блока нет
  const profile = [projectProfileBlock(getProject(db, pid) ?? proj), taskDecisionsBlock(db, pid, detail.scope, opts.log), rulesBlock].filter((s) => s !== "").join("\n");
  // Context Slicer: экспорты и тесты файлов scope — без модели, в пределах ~100 мс
  const map = role === "worker" ? scopeMap(wt, detail.scope) : "";
  // прошлый запуск был на другом движке (запасная цепочка, лимит) — выжимка его журнала, чтобы не начинать с нуля
  const handoff = role === "worker" ? handoffBlock(db, pid, id, te.engine, opts.logsDir) : "";
  const warnAll = [warn, handoff].filter((s) => s !== "").join("\n");
  const prompt =
    role === "reviewer"
      ? reviewPrompt(job, adapter.boardHelp?.(job) ?? defaultReviewHelp(job), task.owner ?? "", kbBlock, profile)
      : workerPrompt(job, adapter.boardHelp?.(job) ?? defaultWorkerHelp(job), detail.check, kbBlock, profile, warnAll, map);
  job.prompt = withInstruction(db, prompt, who);
  if (role === "worker" && adapter.resume) {
    const r = resumeAfterAnswer(db, pid, id, te.engine, te.accountId ?? "default");
    if (r) {
      job.resumeSessionId = r.sessionId;
      job.resumePrompt =
        `Владелец ответил на твою паузу по задаче ${id}: «${r.answer}». ` +
        `Файл задачи ${taskFile} обновлён (журнал с ответом). Продолжай с того места, где остановился: тот же worktree, те же правила доски; ` +
        `закончив — отметь критерии, заполни «Итог», сделай git commit и закрой задачу (done).`;
    }
  }
  return { job, taskFile };
}
