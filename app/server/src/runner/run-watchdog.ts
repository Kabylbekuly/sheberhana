import type { AgentState } from "@sheberhana/shared";

// Сторож запуска исполнителя: предел всего запуска (run_max_min) и предел тишины (run_silent_min).
// Ожидание владельца по hook движка (permission/question, setAgentState) в оба предела тоже не идёт.
// Тишина — ни одного события движка; время ожидания слота проверки в sheber done тишиной не считается.
// Время, пока машина перегружена (runner/capacity.ts, overload), в оба предела не идёт: под нагрузкой агент молчит
// не потому, что завис. Но продлить предел перегрузка может не больше чем вдвое — иначе настоящее зависание
// на постоянно перегруженной машине не остановилось бы никогда.

export interface WatchdogLimits {
  /** Предел всего запуска, мин; 0 — выключен. */
  maxMin: number;
  /** Предел тишины, мин; 0 — выключен. */
  silentMin: number;
}

export interface WatchdogSignal {
  kind: "max" | "silent";
  reason: string;
}

export interface WatchdogHooks {
  /** Перегружена ли машина сейчас: что её держит или null. Нет — перегрузка не учитывается. */
  overloaded?: () => string | null;
  /** Предел наступил бы, но время перегрузки не в счёт: раз на каждый отрезок тишины и раз на весь запуск. */
  onDefer?: (s: WatchdogSignal) => void;
}

/** Во сколько раз перегрузка машины может продлить предел. */
export const OVERLOAD_STRETCH = 2;

/** Часы и шаг проверки; тесты подменяют. */
export const watchdogEnv = { now: (): number => Date.now(), tickMs: 30_000 };

export interface RunWatchdog {
  /** Пришло событие движка: тишина отсчитывается заново. */
  touch(): void;
  /** Начало ожидания (слот проверки): тишина не копится. */
  pause(): void;
  /** Конец ожидания: тишина отсчитывается заново. */
  resume(): void;
  /**
   * Живая сессия ждёт владельца (ответ на вопрос, «Продолжить» после остановки): ни тишина, ни время всего запуска
   * не копятся — ожидание ограничено своей настройкой live_wait_min.
   */
  wait(): void;
  /** Конец ожидания владельца: тишина отсчитывается заново. */
  unwait(): void;
  /**
   * Состояние агента по hook движка: permission/question — ожидание владельца, время в оба предела не идёт.
   * working, finished (конец хода, не процесса) и null снимают только это ожидание и начинают новый отрезок
   * тишины; live wait и пауза проверки не затрагиваются. Повтор состояния ничего не меняет.
   */
  setAgentState(state: AgentState | null): void;
  /**
   * Ресурсная пауза (SIGSTOP по памяти): время паузы любой длины не идёт ни в max, ни в тишину, без OVERLOAD_STRETCH.
   * Идемпотентно; пересечение с другими ожиданиями вычитается один раз; после снятия тишина отсчитывается заново.
   */
  setMemoryPaused(paused: boolean): void;
  /** Проверка по часам; срабатывает не больше одного раза. */
  check(): WatchdogSignal | null;
  stop(): void;
}

const MIN = 60_000;
const mins = (ms: number) => Math.round(ms / MIN);

/**
 * Предел с учётом перегрузки: сработал ли он и с какой причиной; отсрочен — defer.
 * elapsed — сколько прошло, excused — из них машина была перегружена.
 */
function limitState(limitMin: number, elapsed: number, excused: number, what: { trip: string; now: string }, busy: string) {
  const limit = limitMin * MIN;
  if (elapsed < limit) return null;
  if (elapsed >= limit * OVERLOAD_STRETCH) {
    return { trip: excused > 0 ? `${what.trip} ${mins(elapsed)} мин, из них ${mins(excused)} мин машина была перегружена` : `${what.trip} ${limitMin} мин` };
  }
  if (elapsed - excused >= limit) {
    return { trip: excused > 0 ? `${what.trip} ${limitMin} мин, не считая ${mins(excused)} мин перегрузки машины` : `${what.trip} ${limitMin} мин` };
  }
  return {
    defer:
      `${what.now} ${limitMin} мин, но машина перегружена (${busy}): время перегрузки не в счёт, ` +
      `предел продлевается не дальше ${limitMin * OVERLOAD_STRETCH} мин`,
  };
}

/** Сторож запуска; onTrip вызывается один раз. Оба предела 0 — таймер не заводится. */
export function createRunWatchdog(limits: WatchdogLimits, onTrip: (s: WatchdogSignal) => void, hooks: WatchdogHooks = {}): RunWatchdog {
  const started = watchdogEnv.now();
  let lastEvent = started;
  let lastCheck = started;
  let paused = 0;
  // живая сессия ждёт владельца: ни тишина, ни время запуска не идут; waited — сколько ждали всего
  let waiting = 0;
  let waited = 0;
  // агент ждёт владельца по hook: флаг, а не счётчик — повтор события не копится
  let hookWait = false;
  // ресурсная пауза: тоже флаг; общий счёт ожидания waited — пересечения с другими поводами вычитаются один раз
  let memoryPaused = false;
  let tripped = false;
  // сколько из запуска и из нынешней тишины машина была перегружена; последняя причина перегрузки
  let excusedRun = 0;
  let excusedSilent = 0;
  let lastBusy = "";
  let deferredMax = false;
  let deferredSilent = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const restartSilence = () => {
    lastEvent = watchdogEnv.now();
    excusedSilent = 0;
    deferredSilent = false;
  };
  const check = (): WatchdogSignal | null => {
    if (tripped) return null;
    const now = watchdogEnv.now();
    const dt = Math.max(0, now - lastCheck);
    lastCheck = now;
    if (waiting > 0 || hookWait || memoryPaused) {
      waited += dt;
      return null;
    }
    const busy = hooks.overloaded?.() ?? null;
    if (busy) {
      lastBusy = busy;
      excusedRun += dt;
      if (paused === 0) excusedSilent += dt;
    }
    let s: WatchdogSignal | null = null;
    const max = limits.maxMin > 0 ? limitState(limits.maxMin, now - started - waited, excusedRun, { trip: "шёл дольше", now: "идёт дольше" }, lastBusy) : null;
    const silent =
      limits.silentMin > 0 && paused === 0
        ? limitState(limits.silentMin, now - lastEvent, excusedSilent, { trip: "молчал", now: "молчит" }, lastBusy)
        : null;
    if (max?.trip) s = { kind: "max", reason: max.trip };
    else if (silent?.trip) s = { kind: "silent", reason: silent.trip };
    if (s) {
      tripped = true;
      onTrip(s);
      return s;
    }
    if (max?.defer && !deferredMax) {
      deferredMax = true;
      hooks.onDefer?.({ kind: "max", reason: max.defer });
    }
    if (silent?.defer && !deferredSilent) {
      deferredSilent = true;
      hooks.onDefer?.({ kind: "silent", reason: silent.defer });
    }
    return null;
  };
  if (limits.maxMin > 0 || limits.silentMin > 0) {
    timer = setInterval(check, watchdogEnv.tickMs);
    timer.unref();
  }
  return {
    touch: restartSilence,
    pause: () => {
      paused++;
    },
    resume: () => {
      if (paused > 0) paused--;
      restartSilence();
    },
    setMemoryPaused: (next) => {
      if (next === memoryPaused) return;
      if (tripped) {
        memoryPaused = next;
        return;
      }
      if (next) {
        // прошедшее до паузы время — рабочее (или уже ожидание): учесть по текущему состоянию, затем начать паузу
        check();
        memoryPaused = true;
      } else {
        // прошедшее время паузы — ожидание
        const now = watchdogEnv.now();
        waited += Math.max(0, now - lastCheck);
        lastCheck = now;
        memoryPaused = false;
        restartSilence();
      }
    },
    wait: () => {
      waiting++;
    },
    unwait: () => {
      if (waiting > 0) waiting--;
      restartSilence();
    },
    setAgentState: (state) => {
      const next = state === "permission" || state === "question";
      if (next === hookWait) {
        return;
      }
      if (next) {
        // прошедшее до вопроса время — рабочее: засчитать его до начала ожидания
        if (waiting === 0 && !memoryPaused) check();
        hookWait = true;
      } else {
        // прошедшее время вопроса — ожидание
        if (waiting === 0 && !memoryPaused) {
          const now = watchdogEnv.now();
          waited += Math.max(0, now - lastCheck);
          lastCheck = now;
        }
        hookWait = false;
        restartSilence();
      }
    },
    check,
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
