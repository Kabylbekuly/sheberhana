import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID, engineProvider, isTrusted } from "@sheberhana/shared";
import type { Agent, EngineEvent, Project, Task } from "@sheberhana/shared";
import { priceUsage, usageLine } from "../core/budget.ts";
import { nowSecond } from "../core/time.ts";
import { getModelByKey, listModels } from "../db/agents.ts";
import { engineLimit, saveLimitSnapshots, setLimitHit } from "../db/quota.ts";
import { finishRun, getUsage, insertRun, insertUsage, setRunPid, setRunSession } from "../db/runs.ts";
import { getTask, getTaskDetail, updateTask } from "../db/tasks.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import type { EngineAdapter, EngineDenial, EngineRole } from "../engines/types.ts";
import { choiceLine } from "../routing/choose.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { createSleepWatch } from "./keep-awake.ts";
import { fitModel } from "./model-fit.ts";
import { eventRunStep, readTaskBody, setRunStep } from "./session.ts";
import type { EngineRun } from "./worker-claim.ts";
import { getLiveWaitMin, getRunMaxMin, getRunSilentLimitMin } from "../db/settings.ts";
import { liveRun, openLive } from "./live-session.ts";
import { createRunWatchdog } from "./run-watchdog.ts";
import { createStuckDetector } from "./stuck-detector.ts";
import type { StuckSignal } from "./stuck-detector.ts";
import { STOPPED, prepareJob } from "./worker-context.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { authHit } from "./auth-hit.ts";
import { resolveAccount } from "./account-retry.ts";
import { agentStates } from "./agent-state.ts";
import type { AgentStateChannel } from "./agent-state.ts";

// Запуск движка: запись запуска, поток событий в лог и шину, сон компьютера, расход и лимиты.

/** Файл лога запуска. */
export function runLogPath(logsDir: string, runId: number): string {
  return path.join(logsDir, `run-${runId}.log`);
}

/** Строка лога запуска: время, тип, текст в одну строку. */
export function logLine(type: string, text: string): string {
  return `${nowSecond()} ${type} ${text.replace(/\r?\n/g, "\\n")}\n`;
}

/** Стоимость с округлением до 4 знаков, как `%.4f` в kit: 0.06078220000000001 → 0.0608. */
export function roundCost(usd: number): number {
  return Math.round(usd * 10000) / 10000;
}

/** Ошибка продолжения сессии CLI («No conversation found with session ID …», codex «thread/resume failed: no rollout»). */
const SESSION_ERROR = /session|conversation|сесси|thread\/resume|rollout/i;

/** Итог одного запуска движка. */
export interface Launch {
  exitCode: number | null;
  usage: Extract<EngineEvent, { type: "usage" }> | null;
  seconds: number;
  endError: string;
  runId: number;
  /** Запуск прерван StuckDetector: причина зацикливания (задача уже на паузе). */
  stuck?: string;
  /** Отказы движка в правах за запуск (EngineJob.onDenials); не было — поля нет. */
  denials?: EngineDenial[];
  /** Аккаунт движка этого запуска; default — поля нет. Отказы и снимки лимита относятся к нему. */
  accountId?: string;
  /** Итог limitHit для этого запуска (считается один раз): строка причины или null; не считали — поля нет. */
  limit?: string | null;
  /** Запуска не было: все аккаунты движка уже испробованы или заняты отказом (обход аккаунтов, account-retry.ts). */
  noAccount?: true;
}

/** Причина возврата задачи при ошибке старта: код и текст ошибки движка (stderr), чтобы он был виден в журнале задачи. */
export function startFailure(engine: string, res: Launch): string {
  const text = res.endError.trim().slice(0, 500);
  return `движок ${engine} не запустился (код ${res.exitCode})${text ? `: ${text}` : ""}`;
}

export async function launch(
  ctx: WorkerCtx,
  role: EngineRole,
  task: Task,
  wt: string,
  te: EngineRun,
  choice: ModelChoice,
  adapter: EngineAdapter,
  proj: Project,
  who: Agent | undefined,
  warn = "",
  tried?: ReadonlySet<string>,
): Promise<Launch> {
  const { db, board, bus, pid, name, signal, opts } = ctx;
  const id = task.id;
  const fit = fitModel(listModels(db), te.engine, te.model);
  if (fit.dropped) {
    const { model: _drop, ...rest } = te;
    te = rest;
    board.note(pid, id, "sheber", `модель ${fit.dropped} не для движка ${te.engine} — запуск на модели движка по умолчанию`);
  }
  // аккаунт выбирается здесь, по состоянию на сейчас, и записывается в запуск и задание; общего активного аккаунта нет
  const first = resolveAccount(db, te, tried);
  if (!first) return { exitCode: null, usage: null, seconds: 0, endError: "", runId: 0, noAccount: true };
  te = first;
  const { job, taskFile } = await prepareJob(ctx, role, task, wt, te, adapter, proj, who, warn);
  // перепроверка перед стартом: пока готовили задание, другой исполнитель мог записать отказ этого аккаунта
  const again = resolveAccount(db, te, tried);
  if (!again) return { exitCode: null, usage: null, seconds: 0, endError: "", runId: 0, noAccount: true };
  if ((again.accountId ?? DEFAULT_ACCOUNT_ID) !== (te.accountId ?? DEFAULT_ACCOUNT_ID)) {
    te = again;
    // продолжение сессии принадлежит аккаунту, на котором она шла: на другом — полное задание
    delete job.resumeSessionId;
    delete job.resumePrompt;
    if (te.accountId) job.accountId = te.accountId;
    else delete job.accountId;
  }
  const account = te.accountId ?? DEFAULT_ACCOUNT_ID;
  // StuckDetector — только у исполнителя: свой сигнал прерывает этот запуск, не весь цикл исполнителя
  const stuckAbort = new AbortController();
  const detector = role === "worker" ? createStuckDetector() : null;
  let stuck: StuckSignal | null = null;
  // задача на доверии (без галочек строгости): зацикливание только записывается в журнал, запуск идёт дальше, паузы нет;
  // сторож запуска (предел времени и тишины) прерывает всегда
  const trusted = isTrusted(task);
  let stuckNoted = false;
  const onStuck = (s: StuckSignal | null) => {
    if (!s || stuck) return;
    if (trusted && s.kind !== "watchdog") {
      if (stuckNoted) return;
      stuckNoted = true;
      opts.log(`${id}: ${s.reason} (задача на доверии — без паузы)`);
      try {
        board.note(pid, id, "sheber", `${s.reason} — задача на доверии: запуск не прерван, паузы нет`);
      } catch {
        /* журнал — справка: запуск из-за записи не роняем */
      }
      return;
    }
    stuck = s;
    opts.log(`${id}: ${s.reason}`);
    stuckAbort.abort();
  };
  // сторож запуска: предел времени и тишины (run-watchdog.ts), срабатывает тем же путём, что детектор;
  // пока машина перегружена, пределы продлеваются — отсрочка видна в журнале задачи
  const watchdog = detector
    ? createRunWatchdog(
        { maxMin: getRunMaxMin(db), silentMin: getRunSilentLimitMin(db) },
        (s) => onStuck({ kind: "watchdog", count: 0, what: s.kind, reason: s.reason }),
        {
          ...(opts.overload ? { overloaded: opts.overload } : {}),
          onDefer: (s) => {
            opts.log(`${id}: ${s.reason}`);
            try {
              board.note(pid, id, "sheber", s.reason);
            } catch {
              /* журнал — справка: запуск из-за записи не роняем */
            }
          },
        },
      )
    : null;
  if (detector) {
    job.signal = AbortSignal.any([signal, stuckAbort.signal]);
    // ответы инструментов (claude, qwen): повтор — тот же вызов с тем же ответом, ожидание фона — не повтор
    job.onToolResult = (a) => onStuck(detector.onToolResult(a));
    // провал проверки в sheber done — единственный итог команды, который виден сервису (в потоке EngineEvent кодов выхода нет)
    const base = job.session;
    job.session = {
      ...base,
      done: async (o) => {
        // ожидание слота проверки и сама проверка — не тишина
        watchdog?.pause();
        let r;
        try {
          r = await base.done(o);
        } finally {
          watchdog?.resume();
        }
        onStuck(detector.onResult("sheber done", r.ok ? 0 : 1, r.message));
        return r;
      },
    };
  }

  const t0 = Date.now();
  const run = insertRun(db, {
    project_id: pid,
    task_id: id,
    agent: name,
    ...(who ? { agent_id: who.id } : {}),
    role,
    engine: te.engine,
    ...(te.model ? { model: te.model } : {}),
    started: nowSecond(),
    ...(choice.level ? { complexity: choice.level } : {}),
    model_source: choice.source,
    model_reason: choice.reason,
    account_id: account,
  });
  // pid процесса — в запись запуска: после падения сервиса по нему снимем сироту (runner/restart.ts)
  job.onStart = (procPid) => setRunPid(db, run.id, procPid);
  // снимок окон лимита подписки — для процентов; сбой записи запуск не роняет
  job.onSession = (sessionId) => {
    try {
      setRunSession(db, run.id, sessionId);
    } catch (e) {
      opts.log(`${id}: не удалось сохранить сессию движка: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  job.onLimit = (windows) => {
    try {
      saveLimitSnapshots(db, te.engine, run.id, windows, nowSecond(), account);
    } catch (e) {
      opts.log(`${id}: не удалось сохранить снимок лимита: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  // отказы движка в правах — структурно, для вопроса «Разрешить команду в проекте?» (worker-post.ts)
  const denials: EngineDenial[] = [];
  job.onDenials = (d) => denials.push(...d);
  board.noteRun(pid, id, "sheber", choiceLine(choice), run.id);
  bus.emit({ type: "run.started", run });
  // состояние агента по хуку движка: канал на попытку; сигнал прежней попытки или запуска игнорируется
  const states = agentStates(bus);
  let channel: AgentStateChannel | null = null;
  const beginAttempt = () => {
    if (channel?.close()) ctx.state();
    detector?.setAgentState(null);
    watchdog?.setAgentState(null);
    const mine = states.open(pid, name, run.id);
    channel = mine;
    job.onAgentState = (u) => {
      if (!mine.update(u)) return;
      detector?.setAgentState(u.state);
      watchdog?.setAgentState(u.state);
      ctx.state();
    };
  };
  const endAttempts = () => {
    if (channel?.close()) ctx.state();
    channel = null;
    detector?.setAgentState(null);
    watchdog?.setAgentState(null);
  };
  beginAttempt();

  let exitCode: number | null = null;
  // присваивается в замыкании handle: без приведения TS считает значение всегда null
  let usage = null as Launch["usage"];
  let ended = false;
  const logFile = opts.logsDir ? runLogPath(opts.logsDir, run.id) : null;
  if (logFile) {
    try {
      await fs.mkdir(path.dirname(logFile), { recursive: true });
    } catch {
      /* лог — не повод ронять запуск */
    }
  }
  const writeLog = async (type: string, text: string) => {
    if (!logFile) return;
    try {
      await fs.appendFile(logFile, logLine(type, text));
    } catch {
      /* лог — не повод ронять запуск */
    }
  };
  let endError = "";
  const emit = (event: EngineEvent) => {
    if (event.type === "end" && event.error) endError = event.error;
    const step = event.type === "end" ? null : eventRunStep(event, nowSecond());
    if (step !== undefined) {
      setRunStep(db, run.id, pid, id, step);
      bus.emit({ type: "run.step", run_id: run.id, project_id: pid, task_id: id, step });
    }
    bus.emit({ type: "run.event", run_id: run.id, project_id: pid, task_id: id, event });
  };
  await writeLog("start", `${role} ${name} · ${id} · ${te.engine}${te.model ? ` ${te.model}` : ""} · ${choice.reason}`);
  // сон компьютера между шагами запуска — в журнал задачи: иначе непонятно, почему запуск шёл час
  const sleepWatch = createSleepWatch(opts.clock);
  const noteSleep = () => {
    const min = sleepWatch.tick();
    if (min === null) return;
    opts.log(`${id}: компьютер спал ${min} мин`);
    try {
      board.note(pid, id, "sheber", `компьютер спал ${min} мин`);
    } catch {
      /* задачу могли убрать — запуск из-за записи не роняем */
    }
  };
  // живая сессия (окно «Терминал», live-session.ts): вопрос владельцу не завершает процесс, ответ — в ту же сессию
  const live = openLive(adapter, job, {
    db, board, bus, projectId: pid, taskId: id, agent: name, engine: te.engine, runId: run.id, waitMin: getLiveWaitMin(db), log: opts.log,
    ...(watchdog ? { watch: { wait: watchdog.wait, unwait: watchdog.unwait } } : {}),
    feed: (type, text) => {
      void writeLog(type, text);
      bus.emit({ type: "run.event", run_id: run.id, project_id: pid, task_id: id, event: { type: "text", text } });
    },
  });
  const handle = async (ev: EngineEvent) => {
    emit(ev);
    if (ev.type === "text") await writeLog("text", ev.text);
    else if (ev.type === "step") await writeLog("step", ev.tool ? `${ev.tool}: ${ev.text}` : ev.text);
    if (ev.type === "usage") usage = ev;
    else if (ev.type === "end") {
      exitCode = ev.exit_code;
      ended = true;
    }
    if (detector && !ended) onStuck(detector.onEvent(ev));
  };
  try {
    // продолжение сессии: отказ по сессии до всякой работы — не итог запуска, а повод повторить полным запуском
    for (let attempt = 0; attempt < 2 && !ended; attempt++) {
      const resuming = job.resumeSessionId !== undefined;
      if (attempt > 0) beginAttempt();
      let progress = false;
      let held: EngineEvent | null = null;
      let retry = false;
      for await (const ev of liveRun(adapter, job, live)) {
        noteSleep();
        watchdog?.touch();
        if (ended) break;
        if (resuming && !progress) {
          if (ev.type === "usage") {
            held = ev;
            continue;
          }
          if (ev.type === "end" && ev.exit_code !== null && ev.exit_code !== 0 && !signal.aborted && SESSION_ERROR.test(ev.error ?? "")) {
            retry = true;
            break;
          }
          if (ev.type === "text" || ev.type === "step") progress = true;
          if (held) {
            await handle(held);
            held = null;
          }
        }
        await handle(ev);
      }
      if (!retry) {
        if (held && !ended) await handle(held);
        break;
      }
      await writeLog("text", `[sheberhana] сессия ${job.resumeSessionId} не продолжена, запуск заново полным заданием`);
      delete job.resumeSessionId;
      delete job.resumePrompt;
    }
  } catch (e) {
    if (!ended) {
      exitCode = 1;
      ended = true;
      emit({ type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) });
    }
  }
  watchdog?.stop();
  live?.close();
  endAttempts();
  if (!ended) {
    // поток кончился без end — как упавший движок
    exitCode = signal.aborted || stuck ? null : 1;
    emit(signal.aborted || stuck ? { type: "end", exit_code: null, error: STOPPED } : { type: "end", exit_code: 1, error: "поток событий кончился без end" });
  }
  // TS не видит присваивания в замыкании onStuck
  const stuckSignal = stuck as StuckSignal | null;
  if (stuckSignal && !signal.aborted) {
    endError = stuckSignal.reason;
    await writeLog("text", `[sheberhana] запуск прерван: ${stuckSignal.reason}`);
  }
  const seconds = Math.max(0, Math.round((Date.now() - t0) / 1000));

  let saved = null;
  if (usage) {
    // движок цену не сообщил (Codex, Antigravity) — считаем по каталогу моделей
    const priced = priceUsage(usage, getModelByKey(db, engineProvider(te.engine), usage.model));
    usage = { ...usage, cost_usd: priced.cost_usd };
    const { type: _t, ...fields } = usage;
    saved = { run_id: run.id, ...fields, cost_source: priced.cost_source };
    insertUsage(db, saved);
  }
  const status = signal.aborted ? "stopped" : usage ? usage.status : "error";
  const done = finishRun(db, run.id, { finished: nowSecond(), status, exit_code: exitCode, seconds });
  bus.emit({ type: "run.finished", run: done, usage: saved });
  await writeLog(
    "end",
    `${status}, код ${exitCode ?? "—"}${endError ? `: ${endError}` : ""} · ` +
      (saved ? usageLine(te.engine, { ...saved, cost_usd: roundCost(saved.cost_usd) }, seconds) : `расход неизвестен · ${seconds} с`),
  );

  // модель правит «Итог» и отметки в файле: body забираем и без done; проверяющий файл не правит —
  // его копия устарела, если reject дописал замечания в тело (проверка другим агентом)
  const body = role === "reviewer" ? null : await readTaskBody(taskFile);
  if (body !== null && getTask(db, pid, id) && body !== getTaskDetail(db, pid, id)!.body) {
    board.update(pid, id, { body });
  }
  if (stuckSignal && !signal.aborted) {
    // пауза с причиной цикла: владелец или эскалация решают, что дальше; задачу, ушедшую от нас, не трогаем
    const cur = getTask(db, pid, id);
    if (cur?.status === "work" && cur.owner === name) {
      try {
        board.hold(pid, id, stuckSignal.reason, "auto");
      } catch (e) {
        opts.log(`${id}: не удалось поставить на паузу: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  // отказы не теряются и у прерванного запуска: зацикливание часто и вызвано повторными отказами
  const denied = denials.length > 0 ? { denials } : {};
  const acc = te.accountId ? { accountId: te.accountId } : {};
  if (stuckSignal && !signal.aborted) return { exitCode, usage, seconds, endError, runId: run.id, stuck: stuckSignal.reason, ...denied, ...acc };
  return { exitCode, usage, seconds, endError, runId: run.id, ...denied, ...acc };
}

/**
 * Отказ движка по лимиту или из-за слетевшего входа (runner/auth-hit.ts): запомнить и вернуть строку причины;
 * не отказ — null.
 */
export function limitHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  if (res.limit !== undefined) return res.limit; // уже записан (обход аккаунтов): второй раз не пишем
  res.limit = detectHit(ctx, engine, res, taskId);
  return res.limit;
}

function detectHit(ctx: WorkerCtx, engine: string, res: Launch, taskId: string): string | null {
  const { db } = ctx;
  const found = detectEngineLimit(engine, res.endError);
  if (!found) return authHit(ctx, engine, res, taskId);
  const now = new Date();
  const known = found.until !== null;
  const until = found.until ?? new Date(now.getTime() + engineLimit(db, engine).window_hours * 3600_000);
  const untilText = nowSecond(until);
  setLimitHit(db, {
    engine,
    ...(res.accountId ? { account_id: res.accountId } : {}),
    text: found.text,
    time: nowSecond(now),
    until: untilText,
    until_known: known,
    project_id: ctx.pid,
    task_id: taskId,
    run_id: res.runId,
    agent: ctx.name,
  });
  const who = res.accountId ? ` (аккаунт ${res.accountId})` : "";
  return `лимит движка ${engine}${who} исчерпан до ${untilText.slice(0, 16)}${known ? "" : " (время сброса не распознано)"}`;
}

/** Расход в поля задачи и запись в журнал. */
export function charge(ctx: WorkerCtx, id: string, role: EngineRole, engine: string, res: Launch): void {
  const { db, board, bus, pid, name } = ctx;
  const what = role === "reviewer" ? "проверки" : "запуска";
  const t = getTask(db, pid, id);
  if (!t) return;
  if (res.usage) {
    const u = res.usage;
    const cost = Math.round((t.cost + u.cost_usd) * 100) / 100;
    const tokens = t.tokens + u.input + u.output + u.cache_read + u.cache_write;
    const nt = updateTask(db, pid, id, { cost, tokens });
    bus.emit({ type: "task.changed", project_id: pid, task: nt });
    const { type: _t, ...rest } = u;
    const line = usageLine(engine, { run_id: 0, ...rest, cost_usd: roundCost(u.cost_usd), cost_source: getUsage(db, res.runId)?.cost_source }, res.seconds);
    board.note(pid, id, name, `расход ${what}: ${line}`, "usage");
  } else {
    board.note(pid, id, name, `расход ${what}: расход неизвестен: движок ${engine} его не сообщил`, "usage");
  }
}
