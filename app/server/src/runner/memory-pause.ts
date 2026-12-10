import type { MemoryPressure } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

// Пауза по памяти: при долгом critical замораживаем (SIGSTOP) группу процессов младшего исполнителя,
// после разгрузки размораживаем (SIGCONT) её же. Контроллер один на пул всех проектов.
// Правила владельца: critical подряд не меньше 60 с; разгрузка — 30 с подряд normal; младший — исполнитель
// с наибольшим since (при равенстве — зарегистрированный позже); одна пауза за раз.
// SIGSTOP не освобождает занятую RAM сразу — проверяем остановку работы группы, не падение памяти.
// Трогаем только группы, которые исполнитель сам зарегистрировал через job.onStart своего запуска.

/** Сколько непрерывно держится critical до паузы, мс. */
export const CRITICAL_MS = 60_000;
/** Сколько непрерывно держится normal до возобновления, мс. */
export const CALM_MS = 30_000;
/** Период опроса памяти, мс. */
export const TICK_MS = 5_000;

/** Живая группа процессов одного запуска исполнителя. */
export interface PauseTarget {
  /** Исполнитель: проект + имя. */
  projectId: number;
  name: string;
  /** Когда исполнитель запущен (YYYY-MM-DD HH:MM:SS): чем позже, тем он младше. */
  since: string;
  runId: number;
  /** pid лидера группы (движки стартуют detached). */
  pid: number;
  /** Отмена запуска: остановленную группу размораживаем, иначе SIGTERM до неё не дойдёт. */
  signal: AbortSignal;
  /** Пауза началась/кончилась (at — мс по часам контроллера). */
  onChange(paused: boolean, at: number): void;
  log?(line: string): void;
}

export interface MemoryPauseDeps {
  /** Давление памяти; не знаем — undefined. */
  probe: () => MemoryPressure | undefined;
  now?: () => number;
  /** Сигнал группе (pid положительный); бросает ошибку с code, как process.kill. */
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  criticalMs?: number;
  calmMs?: number;
  tickMs?: number;
}

export interface MemoryPauseController {
  /** Зарегистрировать живую группу; новая регистрация исполнителя заменяет прежнюю. Возвращает снятие регистрации. */
  register(t: PauseTarget): () => void;
  /** Один шаг: показание памяти → пауза или возобновление. Таймер зовёт его сам. */
  tick(): void;
  /** Разморозить остановленное и остановить таймер (выключение пула). */
  stop(): void;
  /** Сколько групп сейчас зарегистрировано и какая заморожена. */
  state(): { registered: number; paused: { projectId: number; name: string; runId: number; pid: number } | null };
}

interface Reg extends PauseTarget {
  seq: number;
  onAbort: () => void;
}

function defaultKill(pid: number, sig: NodeJS.Signals): void {
  process.kill(-pid, sig);
}

const code = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const keyOf = (t: { projectId: number; name: string }) => `${t.projectId}\0${t.name}`;

export function createMemoryPause(deps: MemoryPauseDeps): MemoryPauseController {
  const now = deps.now ?? (() => Date.now());
  const kill = deps.kill ?? defaultKill;
  const criticalMs = deps.criticalMs ?? CRITICAL_MS;
  const calmMs = deps.calmMs ?? CALM_MS;
  const tickMs = deps.tickMs ?? TICK_MS;
  const regs = new Map<string, Reg>();
  let paused: Reg | null = null;
  let criticalSince: number | null = null;
  let calmSince: number | null = null;
  let seq = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  // диагностика сбоя сигнала — один раз на повтор той же ошибки
  const reported = new Set<string>();

  const report = (r: Reg, what: string, e: unknown) => {
    const line = `пауза по памяти: ${what} группе ${r.pid} не удался: ${e instanceof Error ? e.message : String(e)}`;
    if (reported.has(line)) return;
    reported.add(line);
    r.log?.(line);
  };

  const syncTimer = () => {
    if (regs.size > 0 && !timer) {
      timer = setInterval(tick, tickMs);
      timer.unref();
    } else if (regs.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  /** Группа больше не заморожена: закрыть интервал паузы, не трогая сигналы. */
  const markResumed = (r: Reg) => {
    if (paused !== r) return;
    paused = null;
    calmSince = null;
    reported.clear();
    r.onChange(false, now());
  };

  /** SIGCONT своей остановленной группе; true — группа больше не заморожена (разморожена или исчезла). */
  const resume = (r: Reg, why: string): boolean => {
    if (paused !== r) return true;
    try {
      kill(r.pid, "SIGCONT");
    } catch (e) {
      if (code(e) !== "ESRCH") {
        report(r, "SIGCONT", e);
        return false;
      }
    }
    r.log?.(`пауза по памяти снята: ${why}`);
    markResumed(r);
    return true;
  };

  const drop = (r: Reg, why: string) => {
    if (regs.get(keyOf(r)) !== r) return;
    r.signal.removeEventListener("abort", r.onAbort);
    // регистрация уходит при любом исходе SIGCONT: интервал паузы закрываем, иначе он шёл бы бесконечно
    if (paused === r && !resume(r, why)) markResumed(r);
    regs.delete(keyOf(r));
    syncTimer();
  };

  const pauseYoungest = (t: number) => {
    const order = [...regs.values()].sort((a, b) => (a.since < b.since ? 1 : a.since > b.since ? -1 : b.seq - a.seq));
    for (const r of order) {
      try {
        kill(r.pid, "SIGSTOP");
      } catch (e) {
        if (code(e) === "ESRCH") {
          // группа исчезла: регистрацию убираем и пробуем следующего по возрасту
          r.signal.removeEventListener("abort", r.onAbort);
          regs.delete(keyOf(r));
          continue;
        }
        report(r, "SIGSTOP", e);
        break;
      }
      paused = r;
      calmSince = null;
      reported.clear();
      r.log?.(`пауза по памяти: critical держится ${Math.round(criticalMs / 1000)} с, группа ${r.pid} остановлена`);
      r.onChange(true, t);
      break;
    }
    syncTimer();
  };

  function tick(): void {
    let p: MemoryPressure | undefined;
    try {
      p = deps.probe();
    } catch {
      p = undefined;
    }
    const t = now();
    if (p === "critical") {
      calmSince = null;
      criticalSince ??= t;
      if (!paused && t - criticalSince >= criticalMs) pauseYoungest(t);
      return;
    }
    // warn, неизвестное показание и normal прерывают отсчёт critical
    criticalSince = null;
    if (p === "normal" && paused) {
      calmSince ??= t;
      if (t - calmSince >= calmMs) resume(paused, `normal ${Math.round(calmMs / 1000)} с подряд`);
    } else {
      calmSince = null;
    }
  }

  return {
    register(t) {
      if (!Number.isInteger(t.pid) || t.pid <= 1 || t.signal.aborted) return () => {};
      const old = regs.get(keyOf(t));
      if (old) drop(old, "запуск заменён");
      const r: Reg = { ...t, seq: ++seq, onAbort: () => {} };
      r.onAbort = () => {
        // остановленная группа не получит SIGTERM: размораживаем, регистрацию снимет finally запуска
        if (paused === r && !resume(r, "запуск остановлен")) markResumed(r);
      };
      t.signal.addEventListener("abort", r.onAbort, { once: true });
      regs.set(keyOf(r), r);
      syncTimer();
      return () => drop(r, "запуск закончен");
    },
    tick,
    stop() {
      for (const r of [...regs.values()]) drop(r, "пул остановлен");
      criticalSince = null;
      calmSince = null;
      if (timer) clearInterval(timer);
      timer = null;
    },
    state: () => ({
      registered: regs.size,
      paused: paused ? { projectId: paused.projectId, name: paused.name, runId: paused.runId, pid: paused.pid } : null,
    }),
  };
}

/** Подключение исполнителя к контроллеру: пул строит его на каждого исполнителя (WorkerOptions.memoryPause). */
export interface RunnerPause {
  register(t: Omit<PauseTarget, "projectId" | "name" | "since">): () => void;
  /** Поля runner.state о паузе исполнителя. */
  fields(): { memory_paused_since?: string; memory_paused_ms?: number };
}

export interface MemoryPauseOptions {
  /** Пауза по памяти (runner/memory-pause.ts); нет — запуск не замораживается. */
  memoryPause?: RunnerPause;
}

/** Учёт пауз исполнителя за его жизнь; запись пула хранит только эти поля. */
export interface PauseBook {
  memoryPausedSince?: number;
  memoryPausedMs?: number;
}

export function runnerPause(
  controller: MemoryPauseController,
  who: { projectId: number; name: string; since: string },
  book: PauseBook,
): RunnerPause {
  return {
    register: (t) =>
      controller.register({
        ...who,
        ...t,
        onChange(paused, at) {
          if (paused) book.memoryPausedSince = at;
          else if (book.memoryPausedSince !== undefined) {
            book.memoryPausedMs = (book.memoryPausedMs ?? 0) + Math.max(0, at - book.memoryPausedSince);
            delete book.memoryPausedSince;
          }
          t.onChange(paused, at);
        },
      }),
    fields: () => pauseFields(book),
  };
}

/** Поля shared Runner о паузах исполнителя: текущий интервал отдельно, сумма завершённых — отдельно. */
export function pauseFields(book: PauseBook): { memory_paused_since?: string; memory_paused_ms?: number } {
  const f: { memory_paused_since?: string; memory_paused_ms?: number } = {};
  if (book.memoryPausedSince !== undefined) f.memory_paused_since = nowSecond(new Date(book.memoryPausedSince));
  if (book.memoryPausedMs) f.memory_paused_ms = Math.round(book.memoryPausedMs);
  return f;
}

/** Пауза одного запуска (launch): регистрация группы на onStart и отдельный счёт пауз этого запуска. */
export interface LaunchPause {
  start(pid: number): void;
  end(): void;
  /** Сколько мс из запуска он простоял на паузе, считая идущую. */
  ms(): number;
}

export function launchPause(
  rp: RunnerPause | undefined,
  o: { runId: number; signal: AbortSignal; log: (line: string) => void; changed: (paused: boolean) => void; now?: () => number },
): LaunchPause {
  const now = o.now ?? (() => Date.now());
  let total = 0;
  let since: number | null = null;
  let release = () => {};
  return {
    start(pid) {
      release();
      release = rp
        ? rp.register({
            runId: o.runId,
            pid,
            signal: o.signal,
            log: o.log,
            onChange: (paused, at) => {
              if (paused) since = at;
              else if (since !== null) {
                total += Math.max(0, at - since);
                since = null;
              }
              o.changed(paused);
            },
          })
        : () => {};
    },
    end() {
      release();
      release = () => {};
    },
    ms: () => total + (since !== null ? Math.max(0, now() - since) : 0),
  };
}
