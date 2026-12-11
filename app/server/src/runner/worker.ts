import type { DatabaseSync } from "node:sqlite";
import { ROLE_RIGHTS } from "@sheberhana/shared";
import type { Agent, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { budgetOver } from "../core/budget.ts";
import type { EventBus } from "../core/bus.ts";
import type { LensRunner } from "../core/lenses.ts";
import { usageSince } from "../db/runs.ts";
import { getTask } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { learnFromReturn } from "../kb/lessons.ts";
import { ensureReviewWorktree } from "../git/worktree.ts";
import { exhaustedReason, raiseNote } from "../routing/escalate.ts";
import type { ClockSample } from "./keep-awake.ts";
import { moveOnLimit } from "./fallback.ts";
import { agentBudgetOver, agentTakes, byRule, choose, engineOf, engineWait, nextTask, noTasks, othersBusy, peerWorking, pickFor, pickedChoice, takeOnlyReview, waitForNew, withRule } from "./worker-claim.ts";
import type { Claim } from "./worker-claim.ts";
import { holdEngine } from "./capacity.ts";
import type { MemoryPauseOptions } from "./memory-pause.ts";
import { fuseGate } from "./fuse.ts";
import { notBusy } from "./task-abort.ts";
import { STOPPED, Stop, createCtx, prepareWorktree, sleep } from "./worker-context.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { launchRotating } from "./account-retry.ts";
import { type WorkerJev, afterReview, afterWork, unreview } from "./worker-post.ts";
import { type ScreenshotDeps, screenshotsAfterWork, waitScreenshots } from "./screenshots.ts";
import { envStillBroken } from "./worker-jev.ts";
import { verifyOrphan } from "./worker-verify.ts";
// Цикл одного исполнителя — перенос `cmd_worker` и `review_task` из kit/sheber:
// (проверить чужую) → взять (worker-claim) → рабочая копия и задание (worker-context) →
// движок и расход (worker-execute) → разбор итога (worker-post) → следующая.
// Слияние и соседи — снаружи: onDone(id) и peers() даёт пул.
export { AGENT_ENGINE_WINS, AGENT_MODEL_WINS, agentBudgetOver, agentEngine, agentTakes, pickedChoice, taskEngine } from "./worker-claim.ts";
export { agentCommands, agentInstruction, checkRunnable, isAssembleTask, reviewPrompt, workerPrompt } from "./worker-context.ts";
export { logLine, roundCost, runLogPath } from "./worker-execute.ts";
export { hitMaxTurns, maxTurnsReason } from "./worker-post.ts";

export interface Peer {
  name: string;
  alive: boolean;
  idle: boolean;
  /** Задача, над которой сосед сейчас работает или которую проверяет. */
  task?: string | null;
}

export interface WorkerOptions extends WorkerJev, MemoryPauseOptions {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  projectId: number;
  name: string;
  area?: string;
  /** Движок по умолчанию (SHEBER_ENGINE), если у задачи нет своего. */
  engine: string;
  engines: Record<string, EngineAdapter>;
  /** Исполнители работают с проверкой (SHEBER_REVIEW=1). */
  review: boolean;
  budget: { usd?: number; tokens?: number };
  /** Начало запуска исполнителей (SHEBER_RUN_START), «YYYY-MM-DD HH:MM:SS»: потолок считается с него. */
  runStart: string;
  pollMs: number;
  signal: AbortSignal;
  peers(): Peer[];
  setIdle(idle: boolean): void;
  /** Почему исполнитель ждёт («ждёт движок claude: 6/6»); null — больше не ждёт. */
  setWaiting?(why: string | null): void;
  onDone?(id: string): Promise<void>;
  log(line: string): void;
  /** Папка логов запусков (`<SHEBERHANA_HOME>/logs`): сюда пишется `run-<id>.log`. Нет — лог не пишется. */
  logsDir?: string;
  /** Папка вложений задач (`<SHEBERHANA_HOME>/files`): вложения копируются рядом с файлом задачи. */
  filesDir?: string;
  /** Созданный агент: его роль, движок, модель, инструкция, команды и потолок. Нет — безымянный исполнитель, как раньше. */
  agent?: Agent;
  /**
   * Набор разрешённых задач (запуск дня): исполнитель берёт на работу и на проверку только их и выходит
   * с ONLY_DONE_REASON, как только брать нечего, — без ожидания. Только для безымянного исполнителя.
   */
  only?: (task: Task) => boolean;
  /** Часы для поиска сна компьютера между шагами запуска (тесты); по умолчанию — системные. */
  clock?: () => ClockSample;
  /**
   * Линзы перед проверкой и слиянием сложных задач: исполнитель закрывает задачу с флагом lenses_pending, ждёт линзы
   * и только потом зовёт onDone. Нет — линзы не запускаются (как раньше).
   */
  lenses?: LensRunner;
  /** Снимки до/после у задач сайта (runner/screenshots.ts): подмена для тестов; false — выключены. */
  screenshots?: ScreenshotDeps | false;
  /** Что сейчас перегружает машину (runner/capacity.ts) или null; нет — сторож запуска перегрузку не учитывает. */
  overload?(): string | null;
}

/** Причина выхода исполнителя с `only`, когда из набора брать нечего. */
export const ONLY_DONE_REASON = "отмеченные задачи кончились, выхожу";

export async function runWorker(opts: WorkerOptions): Promise<{ reason: string }> {
  const ctx = createCtx(opts);
  const { db, board, pid, name, area, signal, agent } = ctx;

  if (agent) opts.log(`${name} запущен — агент, роль ${ROLE_RIGHTS[agent.role].label}${area ? `, область ${area}` : ""}`);
  else opts.log(`${name} запущен${area ? `, область ${area}` : ""}`);
  ctx.state();
  // не берём задачу, на которой ещё стоит другой живой исполнитель (снятие паузы, пока прерванный не ушёл)
  const free = notBusy(name, opts.peers);
  // предохранитель проекта (runner/fuse.ts): ни работы, ни проверки, пока владелец не ответит; начатое доделываем
  const fuseHold = fuseGate({ db, pid, name, setWaiting: (why) => opts.setWaiting?.(why), log: opts.log, wait: () => wait(), stop: (why) => { throw new Stop(why); } });

  let reason: string;
  try {
    reason = await loop();
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    reason = e.reason;
  } finally {
    ctx.idle = false;
    opts.setIdle(false);
  }
  if (reason.startsWith("ОШИБКА ЗАПУСКА")) opts.log(reason);
  else opts.log(`${name}: ${reason}`);
  ctx.current = null;
  ctx.state({ alive: false, reason });
  return { reason };

  /** Общий потолок расхода проекта с начала запуска. */
  function spendOver(): string | null {
    const why = budgetOver(usageSince(db, opts.runStart, pid), opts.budget, opts.runStart);
    return why ? `потолок расхода: ${why}. Новых задач не беру` : null;
  }

  async function wait(): Promise<void> {
    ctx.setIdle(true);
    await sleep(opts.pollMs, signal);
  }

  async function loop(): Promise<string> {
    if (agent && opts.only) throw new Stop("ОШИБКА ЗАПУСКА: набор разрешённых задач (only) не для агента — запуск дня берёт только безымянных исполнителей");
    if (agent) return agentLoop(agent);
    if (opts.only) return onlyLoop(opts.only);
    for (;;) {
      if (signal.aborted) return STOPPED;
      adoptLenses();
      const over = spendOver();
      if (over) return over;
      if ((await fuseHold()) || (await verifyOrphan(ctx))) continue; // и прерванная проверка другим агентом
      // проверка чужой работы важнее новой: закрытая задача ждёт только проверяющего
      if (opts.review) {
        const rt = board.reviewTake(pid, name, area ? { area } : {});
        if (rt) {
          await runReview(ctx, rt);
          ctx.setTask(null);
          continue;
        }
      }
      const claim = await nextTask(ctx, free);
      if (!claim) {
        // остались только задачи занятых движков: ждём сессию, не выходим и ничего не захватываем
        if (await engineWait(ctx, free)) continue;
        if (opts.review) {
          // ждём, пока кто-то другой работает: его задача придёт на проверку или вернётся с неё
          if (othersBusy(ctx)) {
            await sleep(opts.pollMs, signal);
            continue;
          }
          if (ctx.count("review") > 0) return "на проверке ждут задачи, проверить некому: нужен ещё исполнитель. Выхожу";
          return noTasks(ctx);
        }
        // свободных нет: ждём, только если чужая работа может что-то разблокировать
        if (await waitForNew(ctx)) {
          await wait();
          continue;
        }
        return noTasks(ctx);
      }
      ctx.setIdle(false);
      await runTask(ctx, claim.task, claim).finally(claim.release);
      ctx.setTask(null);
    }
  }

  /**
   * Сиротские линзы проекта (исполнитель остановлен посреди линз): запустить заново в фоне. Задачи, которые
   * сейчас ведёт живой исполнитель (сам он или сосед), не трогаем — он ждёт их линзы сам.
   */
  function adoptLenses(): void {
    if (!opts.lenses) return;
    const busy = (id: string) => ctx.current === id || opts.peers().some((p) => p.alive && p.task === id);
    opts.lenses.resume({
      projectId: pid,
      engine: agent?.engine ?? opts.engine,
      signal,
      skip: (_p, id) => busy(id),
      after: (_p, id) => {
        if (getTask(db, pid, id)?.status === "done") void opts.onDone?.(id);
      },
    });
  }

  // Цикл исполнителя дня: только разрешённые задачи, без ожидания — ждёт и раздаёт планировщик дня.
  async function onlyLoop(only: (task: Task) => boolean): Promise<string> {
    for (;;) {
      if (signal.aborted) return STOPPED;
      adoptLenses();
      const over = spendOver();
      if (over) return over;
      if (await fuseHold()) continue;
      if (opts.review) {
        const rt = takeOnlyReview(ctx, only);
        if (rt) {
          ctx.setIdle(false);
          await runReview(ctx, rt);
          ctx.setTask(null);
          continue;
        }
      }
      const onlyFree = notBusy(name, opts.peers, only);
      const claim = await nextTask(ctx, onlyFree);
      // из набора остались только задачи занятых движков — ждём сессию, набор не теряем
      if (!claim && (await engineWait(ctx, onlyFree))) continue;
      if (!claim) return ONLY_DONE_REASON;
      ctx.setIdle(false);
      await runTask(ctx, claim.task, claim).finally(claim.release);
      ctx.setTask(null);
    }
  }

  // Цикл агента: берёт только то, что разрешает его роль, и стоит по своему потолку.
  async function agentLoop(a: Agent): Promise<string> {
    const takes = agentTakes(a);
    if (!takes.review && !takes.work) return `роль ${ROLE_RIGHTS[a.role].label} не работает в цикле исполнителя, выхожу`;
    if (takes.review && !opts.review) return "в проекте проверка выключена — проверяющему нечего делать";
    for (;;) {
      if (signal.aborted) return STOPPED;
      adoptLenses();
      const over = spendOver();
      if (over) return over;
      const mine = agentBudgetOver(db, a, opts.runStart);
      if (mine) return `потолок агента: ${mine}. Новых задач не беру`;
      if ((await fuseHold()) || (await verifyOrphan(ctx))) continue; // и прерванная проверка другим агентом

      if (takes.review) {
        const rt = board.reviewTake(pid, name, area ? { area } : {});
        if (rt) {
          ctx.setIdle(false);
          await runReview(ctx, rt);
          ctx.setTask(null);
          continue;
        }
        // нечего проверять: ждём, пока чужая работа может прийти на проверку
        if (ctx.count("work") + ctx.count("new") > 0 && peerWorking(ctx)) {
          await wait();
          continue;
        }
        return "проверять нечего, выхожу";
      }

      const claim = await nextTask(ctx, free);
      if (!claim) {
        if (await engineWait(ctx, free)) continue;
        // прежние правила ожидания; при проверке — ещё и пока у живого проверяющего есть задачи
        if ((await waitForNew(ctx)) || (opts.review && othersBusy(ctx))) {
          await wait();
          continue;
        }
        if (opts.review && ctx.count("review") > 0) return "на проверке ждут задачи, проверить некому: нужен ещё исполнитель. Выхожу";
        return noTasks(ctx);
      }
      ctx.setIdle(false);
      await runTask(ctx, claim.task, claim).finally(claim.release);
      ctx.setTask(null);
    }
  }
}

/** Взятая задача: модель, рабочая копия, агент, запуск движка и разбор итога; занятую сессию движка отпускают снаружи. */
async function runTask(ctx: WorkerCtx, task: Task, claim: Claim): Promise<void> {
  const { board, pid, name, opts } = ctx;
  const id = task.id;
  ctx.setTask(id);
  opts.log(`${name} → ${id}`);
  const { choice: ruled, esc } = choose(ctx, task);
  if (byRule(ruled) && esc.exhausted) {
    board.hold(pid, id, exhaustedReason(esc.exhausted, ruled.model), "auto");
    opts.log(`${id} → hold (повышать модель некуда)`);
    return;
  }
  // проект — свежий из базы: владелец мог поправить setup, основную ветку или команды после запуска исполнителя
  const proj = ctx.fresh();
  const prepared = await prepareWorktree(ctx, id, proj);
  if (!prepared || (await envStillBroken(ctx, id, prepared.wt))) return;
  const { wt, warn } = prepared;
  // задачу вернули: урок из возврата — до нового задания, чтобы он попал и в него; без модели — пропуск
  if (task.returns > 0) {
    const lesson = await learnFromReturn(
      { db: ctx.db, board, bus: ctx.bus, engines: opts.engines, logsDir: opts.logsDir },
      { projectId: pid, taskId: id, repo: ctx.repo, mainBranch: proj.main_branch, cwd: wt, signal: ctx.signal },
    );
    if (lesson === "written" || lesson === "repeated") opts.log(`${id}: урок из возврата записан`);
  }
  const skip: { rule?: string } = {}; // строка правила сбоев от выбора агента — в model_reason
  const picked = await pickFor(ctx, "worker", task, ruled, esc.level, claim.engine, skip);
  const who = picked ?? ctx.agent;
  const choice = picked ? pickedChoice(ruled, picked, skip.rule) : { ...ruled, reason: withRule(ruled.reason, skip.rule) };
  const te = engineOf(task, choice);
  const busy = claim.move(te.engine, ctx.db); // агент увёл на другой движок, а тот у предела — задача в new
  if (busy) return void board.release(pid, id, busy);
  const adapter = opts.engines[te.engine];
  if (!adapter) {
    board.release(pid, id, `нет движка ${te.engine}`);
    throw new Stop(`ОШИБКА ЗАПУСКА: нет движка ${te.engine}. ${id} возвращена в new. Останавливаюсь.`);
  }
  const known = ctx.activeHit(te.engine);
  if (known) return void (await moveOnLimit(ctx, id, te, `${te.engine} — лимит до ${known.until.slice(0, 16)}, пропущен`));
  if (byRule(ruled) && esc.pending) board.note(pid, id, "sheber", raiseNote(esc.pending, choice.model));
  const res = await launchRotating(ctx, "worker", task, wt, te, choice, adapter, proj, who, warn);
  if (!ctx.signal.aborted) await screenshotsAfterWork(ctx, id, wt); // до проверки и слияния
  await afterWork(ctx, id, te, wt, res);
}

/** Задача на проверке: рабочая копия проверки, модель, агент, запуск движка и разбор решения. */
async function runReview(ctx: WorkerCtx, task: Task): Promise<void> {
  const { board, pid, name, opts } = ctx;
  const id = task.id;
  ctx.setTask(id);
  opts.log(`${name} → проверка ${id} (автор ${task.owner || "?"})`);
  let wt: string;
  try {
    wt = await ensureReviewWorktree(ctx.repo, id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    board.hold(pid, id, msg.startsWith("проверить нельзя") ? msg : `проверить нельзя: ${msg}`, "auto");
    return;
  }
  await waitScreenshots(pid, id); // задание проверяющего — уже со снимками
  // уровень — с учётом повышения, но без паузы и без записи о повышении: это дело исполнителя
  const { choice: ruled, esc } = choose(ctx, task);
  const picked = await pickFor(ctx, "reviewer", task, ruled, esc.level);
  const who = picked ?? ctx.agent;
  const choice = picked ? pickedChoice(ruled, picked) : ruled;
  const te = engineOf(task, choice);
  const adapter = opts.engines[te.engine];
  if (!adapter) {
    unreview(ctx, id, `нет движка ${te.engine}`);
    throw new Stop(`ОШИБКА ЗАПУСКА: нет движка ${te.engine}. Проверка ${id} освобождена. Останавливаюсь.`);
  }
  const proj = ctx.fresh();
  const release = holdEngine(te.engine); // сессия на время запуска, без ожидания: задача уже за проверяющим
  const res = await launchRotating(ctx, "reviewer", task, wt, te, choice, adapter, proj, who).finally(release);
  await afterReview(ctx, id, te, res);
}
