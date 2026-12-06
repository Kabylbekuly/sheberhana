import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { STARS_MEANING, SWARM_ASSEMBLE_SUFFIX } from "@sheberhana/shared";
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
import { ensureTaskWorktree, taskFilePath, taskWorktree, worktreeHoldReason } from "../git/worktree.ts";
import { exportKb, kbPromptBlock } from "../kb/export.ts";
import { lessonsForScope } from "../kb/lessons.ts";
import { kbOutDir } from "../kb/upkeep.ts";
import { projectProfileBlock } from "../projects/profile.ts";
import { starsHelp, withStars } from "../ratings/stars.ts";
import { ChainBranchMissing, chainStartBranch } from "./chain.ts";
import { scopeMap } from "./context-slicer.ts";
import type { EngineRun } from "./worker-claim.ts";
import { createSession } from "./session.ts";
import { beforeRun, taskWorkflow } from "./worker-workflow.ts";
import type { WorkerOptions } from "./worker.ts";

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
  activeHit(engine: string): ReturnType<typeof activeLimitHits>[number] | undefined;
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
      bus.emit(e);
    },
    setIdle(v) {
      ctx.idle = v;
      opts.setIdle(v);
    },
    setTask(id) {
      ctx.current = id;
      ctx.state();
    },
    fresh: () => getProject(db, pid) ?? project,
    count: (status) => listTasks(db, pid, { status: [status] }).length,
    activeHit: (engine) => activeLimitHits(db).find((h) => h.engine === engine),
  };
  return ctx;
}

/** Сборочная подзадача роя («склеить и проверить целиком»): закрывается полной проверкой, без check_fast. */
export function isAssembleTask(task: Pick<Task, "id" | "parent_id">): boolean {
  return task.parent_id !== undefined && task.id === `${task.parent_id}${SWARM_ASSEMBLE_SUFFIX}`;
}

/**
 * Можно ли модели запустить команду check самой: она начинается с разрешённого префикса (или git)
 * и это одна простая команда — движок проверяет каждую часть склейки и подстановки отдельно.
 */
export function checkRunnable(check: string, commands: string[]): boolean {
  const c = check.trim();
  if (c === "" || /[;&|`$<>()\n]/.test(c)) return false;
  return ["git", ...commands].some((p) => c === p || c.startsWith(`${p} `));
}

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

const STARS_LINE = ([5, 4, 3, 2, 1] as const).map((n) => `${n} — ${STARS_MEANING[n]}`).join("; ");

function defaultWorkerHelp(job: EngineJob): string {
  const id = job.taskId ?? "";
  return [
    `Доска: команда sheber (note, hold, ask, expand-scope, discover, done).`,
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
 * Правило о точечных тестах: весь набор агент сам не гоняет — его прогоняет CI, а done проверит связанные.
 * check:related называется, только если проверка проекта его упоминает.
 */
function targetedTestsRule(check: string): string {
  const related = check.includes("check:related") ? " или npm run check:related" : "";
  return `- проверяй себя тестовыми файлами рядом с изменёнными (node --test app/server/test/<файл>.test.ts, npx vitest run <файл>)${related}; весь набор (npm test без файла) не запускай: его прогоняет GitHub CI, а done сам проверит связанные тесты;`;
}

/**
 * Задание исполнителя; profile — блок «О проекте», kb — блок базы знаний, map — «Карта scope»
 * (пустые не добавляются).
 */
export function workerPrompt(job: EngineJob, help: string, check: string, kb = "", profile = "", warn = "", map = ""): string {
  const id = job.taskId ?? "";
  const lines = [
    `Ты исполнитель «${job.agent}» в системе SHEBERHANA. Твоя задача: ${id}.`,
    `Файл задачи: ${job.taskFile}`,
    `Ты уже в своём worktree ${job.cwd} (ветка task/${id}). Работай только здесь и меняй только пути из поля scope.`,
    help,
    `Как вызывать команды (иначе движок откажет во всей команде целиком):`,
    `- каждую команду доски вызывай отдельным вызовом Bash, полным путём, без переменных и без склейки через && или ; с другими командами;`,
    `- git add и git commit — тоже отдельными вызовами Bash, не вместе с проверкой и не с командами доски;`,
  ];
  const cmds = job.allowedCommands;
  lines.push(
    cmds.length > 0
      ? `- кроме git и доски, разрешены только команды проекта: ${cmds.join(", ")} — каждую вызывай отдельно;`
      : `- кроме git и доски, команд проекта тебе не разрешено;`,
  );
  if (check.trim() !== "") {
    if (checkRunnable(check, cmds)) lines.push(`- проверяй себя командой из поля check задачи: ${check}`);
    else lines.push(`- команды из поля check задачи (${check}) нет среди разрешённых: не запускай её вручную — её запустит done. Критерий о том, что проверка или тесты проходят, отметь [x] вместе с остальными: done прогонит проверку и не закроет задачу, если она не проходит, — тогда исправь по её выводу и снова done;`);
    lines.push(targetedTestsRule(check));
  }
  lines.push(`- если движок отказал в команде — не сдавайся: вызови нужное отдельным простым вызовом. Команда hold доступна всегда.`);
  lines.push(
    `Когда готово: в файле задачи отметь [x] выполненные критерии готовности и заполни раздел «Итог» (правь файл своим инструментом правки файлов, не скриптом), сделай git commit в этой ветке и закрой задачу (done). done сам запустит ту же проверку и не закроет задачу, если она не проходит, есть незакоммиченные изменения, пуст «Итог» или остались неотмеченные критерии.`,
    `Если не можешь закончить — поставь задачу на паузу (hold) с конкретной причиной. Не гадай и не обходи.`,
    `Нужен ответ владельца — sheber ask: одна строка вопроса и варианты; что сделано — заметкой sheber note до вопроса. ` +
      `Вид: sheber ask ${id} "вопрос одной строкой" "вариант 1" "вариант 2" (до 4 вариантов, первым ставь рекомендуемый; можно без них).`,
    `Другие задачи не бери — после этой просто заверши работу.`,
  );
  if (warn) lines.push(warn);
  if (map) lines.push(map);
  if (profile) lines.push(profile);
  if (kb) lines.push(kb);
  return lines.join("\n");
}

/** Задание проверяющего; profile — блок «О проекте», kb — блок базы знаний (пустые не добавляются). */
export function reviewPrompt(job: EngineJob, help: string, owner: string, kb = "", profile = ""): string {
  const id = job.taskId ?? "";
  const br = `task/${id}`;
  const base = job.mainBranch;
  const lines = [
    `Ты проверяющий «${job.agent}» в системе SHEBERHANA. Проверяешь чужую закрытую задачу ${id}, её автор — ${owner || "неизвестен"}.`,
    `Файл задачи: ${job.taskFile}`,
    `Ты в рабочей копии задачи ${job.cwd} (ветка ${br}). Код ты НЕ меняешь и НЕ коммитишь — только читаешь и выносишь решение.`,
    `Что сделать:`,
    `1. Прочитай в файле задачи разделы «Цель», «Критерии готовности», «Итог», «Известные пределы» (если есть) и «Журнал» (в журнале могут быть прошлые замечания проверки).`,
    `2. Посмотри изменения: git diff ${base}...${br} и git log ${base}..${br}.`,
    `3. Проверь по коду, что каждый критерий готовности действительно выполнен, а не только отмечен, и что изменения не выходят за поле scope задачи.`,
    `4. ${help}`,
    `5. Одобряя, поставь звёзды 1–5 последним аргументом approve: ${STARS_LINE}. Без звёзд одобрение тоже проходит.`,
    `После решения просто заверши работу. Другие задачи не бери.`,
  ];
  if (profile) lines.push(profile);
  if (kb) lines.push(kb);
  return lines.join("\n");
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
    if (r.setupError) opts.log(`setup завершился с ошибкой: ${r.setupError}`);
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

  const base = createSession({
    db,
    board,
    projectId: pid,
    taskId: id,
    agent: name,
    taskFile,
    worktree: wt,
    check: detail.check,
    // сборочная подзадача роя проверяет всё целиком: полная проверка вместо быстрой
    checkFast: isAssembleTask(task) ? "" : (proj.check_fast ?? ""),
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
  const prompt =
    role === "reviewer"
      ? reviewPrompt(job, adapter.boardHelp?.(job) ?? defaultReviewHelp(job), task.owner ?? "", kbBlock, profile)
      : workerPrompt(job, adapter.boardHelp?.(job) ?? defaultWorkerHelp(job), detail.check, kbBlock, profile, warn, map);
  job.prompt = withInstruction(db, prompt, who);
  if (role === "worker" && adapter.resume) {
    const r = resumeAfterAnswer(db, pid, id, te.engine);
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
