import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Complexity, EngineEvent, ModelSource, Run, Usage } from "@sheberhana/shared";
import { engineProvider } from "@sheberhana/shared";
import { priceUsage, usageLine } from "../core/budget.ts";
import { getModelByKey } from "../db/agents.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { finishRun, getRun, insertRun, insertUsage, setRunSession } from "../db/runs.ts";
import type { EngineAdapter, EngineJob, EngineSession } from "../engines/types.ts";
import { logLine, roundCost, runLogPath } from "../runner/worker.ts";

// Запуск модели в роли lead без задачи: запись в runs и usage, лог запуска, события run.*, остановка по сигналу.
// Используется планировщиком (planner.ts) и общими lead-запусками без привязки к задаче на доске.

export interface LeadRunDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Папка логов запусков; нет — лог не пишется. */
  logsDir?: string | undefined;
}

export interface LeadRunSpec {
  project_id: number;
  /** Задача, к расходу которой относится запуск (например урок из её возврата); нет — запуск без задачи. */
  task_id?: string | undefined;
  adapter: EngineAdapter;
  engine: string;
  model?: string | undefined;
  agent: string;
  /** ID агента в базе (для учёта расхода по агенту). */
  agent_id?: number | undefined;
  /** Метаданные выбора модели для записи в `runs` и первой строки лога. */
  complexity?: Complexity | undefined;
  model_source?: ModelSource | undefined;
  model_reason?: string | undefined;
  /** Метка в первой строке лога (например «план №1»). */
  logLabel?: string | undefined;
  cwd: string;
  /** Куда модели можно писать (например папка плана); нет — только чтение. */
  outDir?: string | undefined;
  /** Папка выгрузки базы знаний (только чтение). */
  kbDir?: string | undefined;
  /**
   * Ход только на чтение (как линза): ни записи, ни команд доски у любого движка. Для заданий, в которые
   * попадает текст участника (⌘K в документе): инъекция не должна получить инструменты.
   */
  readOnly?: boolean | undefined;
  /**
   * Ход без инструментов (⌘K в документе): передаётся в `EngineJob.textOnly`, чтобы `claude` шёл с `--tools ""`.
   */
  textOnly?: boolean | undefined;
  /** Без Bash (ход чата проекта): передаётся в `EngineJob.noShell`. */
  noShell?: boolean | undefined;
  prompt: string;
  maxTurns: number;
  mainBranch: string;
  allowedCommands?: string[] | undefined;
  signal: AbortSignal;
  /** Вызывается синхронно сразу после создания строки в `runs` (до события `run.started`). */
  onStart?: ((run: Run) => void) | undefined;
  /**
   * Продолжить прежнюю сессию движка коротким `resumePrompt` вместо полного `prompt`. Работает, только если заданы
   * оба поля и у адаптера `resume === true`; иначе — полный `prompt`. Отказ продолжения по сессии до первой работы
   * модели — второй заход полным `prompt` в той же строке `runs`.
   */
  resumeSessionId?: string | undefined;
  resumePrompt?: string | undefined;
  /** id сессии, что сообщил движок (уже записан в `runs.engine_session_id`). Ошибка колбэка запуск не роняет. */
  onSession?: ((sessionId: string) => void) | undefined;
  /** Каждое событие потока (как `run.event` на шине). Ошибка колбэка запуск не роняет. */
  onEvent?: ((event: EngineEvent) => void) | undefined;
}

export type LeadRunOutcome = "ok" | "failed" | "stopped";

export interface LeadRunResult {
  run: Run;
  usage: Usage | null;
  outcome: LeadRunOutcome;
  /** Последний непустой текст модели (`event.type === "text"`), или пустая строка. */
  lastText: string;
  /** Текст ошибки из события `end` (если была). */
  endError: string;
  /** Код выхода процесса движка. */
  exitCode: number | null;
  /** Ответ дан в продолжении прежней сессии движка (без запасного полного захода). */
  resumed: boolean;
  /** Последний id сессии, что сообщил движок. */
  sessionId?: string | undefined;
}

type UsageEvent = Extract<EngineEvent, { type: "usage" }>;

const STOPPED = "остановлен";

/** Отказ продолжения по сессии (как в `runner/worker-execute.ts`). */
const SESSION_ERROR = /session|conversation|сесси/i;

/** Расход отказавшего продолжения прибавляется к расходу полного захода: в `usage` одна запись на запуск. */
function addUsage(a: UsageEvent | null, b: UsageEvent | null): UsageEvent | null {
  if (!a) return b;
  if (!b) return a;
  return {
    ...b,
    turns: a.turns + b.turns,
    input: a.input + b.input,
    output: a.output + b.output,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    cost_usd: a.cost_usd + b.cost_usd,
  };
}

/** Ответ на любую команду доски: lead-запуску без задачи команды доски не нужны. */
const NO_BOARD = { ok: false, message: "недоступно: у lead-запуска без задачи нет команд доски" };

export const emptyLeadSession: EngineSession = {
  note: async () => NO_BOARD,
  hold: async () => NO_BOARD,
  done: async () => NO_BOARD,
  approve: async () => NO_BOARD,
  reject: async () => NO_BOARD,
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Запуск модели без задачи в роли `lead`.
 * Создаёт строку в `runs` и шлёт `run.started` синхронно до первого `await`, затем прогоняет адаптер,
 * пишет лог, сохраняет `usage`, закрывает `runs` и шлёт `run.finished`.
 */
export async function runLead(deps: LeadRunDeps, spec: LeadRunSpec): Promise<LeadRunResult> {
  const { db, bus, logsDir } = deps;
  const { signal } = spec;
  const t0 = Date.now();

  const run = insertRun(db, {
    project_id: spec.project_id,
    task_id: spec.task_id ?? null,
    agent: spec.agent,
    ...(spec.agent_id !== undefined ? { agent_id: spec.agent_id } : {}),
    role: "lead",
    engine: spec.engine,
    ...(spec.model ? { model: spec.model } : {}),
    started: nowSecond(),
    ...(spec.complexity !== undefined ? { complexity: spec.complexity } : {}),
    ...(spec.model_source !== undefined ? { model_source: spec.model_source } : {}),
    ...(spec.model_reason !== undefined ? { model_reason: spec.model_reason } : {}),
  });

  try {
    spec.onStart?.(run);
    bus.emit({ type: "run.started", run });

    const job: EngineJob = {
      role: "lead",
      agent: spec.agent,
      taskId: null,
      taskFile: null,
      cwd: spec.cwd,
      ...(spec.outDir ? { outDir: spec.outDir } : {}),
      ...(spec.kbDir ? { kbDir: spec.kbDir } : {}),
      ...(spec.readOnly ? { readOnly: true } : {}),
      ...(spec.textOnly ? { textOnly: true } : {}),
      ...(spec.noShell ? { noShell: true } : {}),
      prompt: spec.prompt,
      ...(spec.model ? { model: spec.model } : {}),
      maxTurns: spec.maxTurns,
      mainBranch: spec.mainBranch,
      allowedCommands: spec.allowedCommands ?? [],
      session: emptyLeadSession,
      signal,
    };
    // продолжение — только когда есть что продолжать и движок это умеет; иначе полный prompt
    if (spec.resumeSessionId && spec.resumePrompt && spec.adapter.resume === true) {
      job.resumeSessionId = spec.resumeSessionId;
      job.resumePrompt = spec.resumePrompt;
    }

    let sessionId: string | undefined;
    job.onSession = (id) => {
      sessionId = id;
      try {
        setRunSession(db, run.id, id);
      } catch {
        /* сбой записи сессии запуск не роняет */
      }
      try {
        spec.onSession?.(id);
      } catch {
        /* ошибка колбэка запуск не роняет */
      }
    };

    // присваиваются в замыкании handle: без приведения TS сузит их до начальных значений
    let exitCode = null as number | null;
    let usage = null as UsageEvent | null;
    let ended = false as boolean;
    let endError = "";
    let lastText = "";

    const logFile = logsDir ? runLogPath(logsDir, run.id) : null;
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

    const emit = (event: EngineEvent) => {
      if (event.type === "end" && event.error) endError = event.error;
      bus.emit({ type: "run.event", run_id: run.id, project_id: spec.project_id, task_id: spec.task_id ?? null, event });
      try {
        spec.onEvent?.(event);
      } catch {
        /* ошибка колбэка запуск не роняет */
      }
    };
    const handle = async (ev: EngineEvent) => {
      emit(ev);
      if (ev.type === "text") {
        if (ev.text.trim() !== "") lastText = ev.text;
        await writeLog("text", ev.text);
      } else if (ev.type === "step") {
        await writeLog("step", ev.tool ? `${ev.tool}: ${ev.text}` : ev.text);
      }
      if (ev.type === "usage") usage = ev;
      else if (ev.type === "end") {
        exitCode = ev.exit_code;
        ended = true;
      }
    };

    const startParts = [
      spec.agent,
      ...(spec.logLabel ? [spec.logLabel] : []),
      `${run.engine}${run.model ? ` ${run.model}` : ""}`,
      ...(spec.model_reason ? [spec.model_reason] : []),
    ];
    await writeLog("start", startParts.join(" · "));

    // расход отказавшего продолжения: прибавится к расходу полного захода
    let carried: UsageEvent | null = null;
    if (!signal.aborted) {
      try {
        // продолжение сессии: отказ по сессии до всякой работы — не итог запуска, а повод повторить полным заданием
        for (let attempt = 0; attempt < 2 && !ended; attempt++) {
          const resuming = job.resumeSessionId !== undefined;
          let progress = false;
          let held: UsageEvent | null = null;
          let retry = false;
          for await (const ev of spec.adapter.run(job)) {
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
            if (held) await handle(held);
            break;
          }
          carried = held;
          await writeLog("text", `[sheberhana] сессия ${job.resumeSessionId} не продолжена, запуск заново полным заданием`);
          delete job.resumeSessionId;
          delete job.resumePrompt;
        }
      } catch (e) {
        if (!ended) {
          exitCode = signal.aborted ? null : 1;
          ended = true;
          emit(signal.aborted ? { type: "end", exit_code: null, error: STOPPED } : { type: "end", exit_code: 1, error: errorMessage(e) });
        }
      }
    }
    if (!ended) {
      exitCode = signal.aborted ? null : 1;
      emit(signal.aborted ? { type: "end", exit_code: null, error: STOPPED } : { type: "end", exit_code: 1, error: "поток событий кончился без end" });
    }

    usage = addUsage(carried, usage);
    const seconds = Math.max(0, Math.round((Date.now() - t0) / 1000));
    let saved: Usage | null = null;
    if (usage) {
      // движок цену не сообщил (Codex, Antigravity) — считаем по каталогу моделей
      const priced = priceUsage(usage, getModelByKey(db, engineProvider(spec.engine), usage.model));
      const { type: _t, ...fields } = { ...usage, cost_usd: priced.cost_usd };
      // как getUsage: источник «engine» в записи не показываем, чтобы ответ совпадал с базой
      saved = { run_id: run.id, ...fields, ...(priced.cost_source !== "engine" ? { cost_source: priced.cost_source } : {}) };
      insertUsage(db, saved);
    }

    const status = signal.aborted ? "stopped" : usage ? usage.status : "error";
    const fin = finishRun(db, run.id, { finished: nowSecond(), status, exit_code: exitCode, seconds });
    bus.emit({ type: "run.finished", run: fin, usage: saved });
    await writeLog(
      "end",
      `${status}, код ${exitCode ?? "—"}${endError ? `: ${endError}` : ""} · ` +
        (saved ? usageLine(run.engine, { ...saved, cost_usd: roundCost(saved.cost_usd) }, seconds) : `расход неизвестен · ${seconds} с`),
    );

    const outcome: LeadRunOutcome = signal.aborted
      ? "stopped"
      : saved !== null && saved.status === "ok" && (exitCode === 0 || exitCode === null)
        ? "ok"
        : "failed";

    const resumed = job.resumeSessionId !== undefined;
    return { run: fin, usage: saved, outcome, lastText, endError, exitCode, resumed, ...(sessionId !== undefined ? { sessionId } : {}) };
  } catch (e) {
    // запуск не должен остаться running при неожиданной ошибке
    try {
      const current = getRun(db, run.id);
      if (current && current.status === "running") {
        const seconds = Math.max(0, Math.round((Date.now() - t0) / 1000));
        const fin = finishRun(db, run.id, { finished: nowSecond(), status: "error", exit_code: null, seconds });
        bus.emit({ type: "run.finished", run: fin, usage: null });
      }
    } catch {
      /* исходная ошибка важнее */
    }
    throw e;
  }
}
