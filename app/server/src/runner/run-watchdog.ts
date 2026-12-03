// Сторож запуска исполнителя: предел всего запуска (run_max_min) и предел тишины (run_silent_min).
// Тишина — ни одного события движка; время ожидания слота проверки в sheber done тишиной не считается.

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

/** Часы и шаг проверки; тесты подменяют. */
export const watchdogEnv = { now: (): number => Date.now(), tickMs: 30_000 };

export interface RunWatchdog {
  /** Пришло событие движка: тишина отсчитывается заново. */
  touch(): void;
  /** Начало ожидания (слот проверки): тишина не копится. */
  pause(): void;
  /** Конец ожидания: тишина отсчитывается заново. */
  resume(): void;
  /** Проверка по часам; срабатывает не больше одного раза. */
  check(): WatchdogSignal | null;
  stop(): void;
}

/** Сторож запуска; onTrip вызывается один раз. Оба предела 0 — таймер не заводится. */
export function createRunWatchdog(limits: WatchdogLimits, onTrip: (s: WatchdogSignal) => void): RunWatchdog {
  const started = watchdogEnv.now();
  let lastEvent = started;
  let paused = 0;
  let tripped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const check = (): WatchdogSignal | null => {
    if (tripped) return null;
    const now = watchdogEnv.now();
    let s: WatchdogSignal | null = null;
    if (limits.maxMin > 0 && now - started >= limits.maxMin * 60_000) {
      s = { kind: "max", reason: `шёл дольше ${limits.maxMin} мин` };
    } else if (limits.silentMin > 0 && paused === 0 && now - lastEvent >= limits.silentMin * 60_000) {
      s = { kind: "silent", reason: `молчал ${limits.silentMin} мин` };
    }
    if (s) {
      tripped = true;
      onTrip(s);
    }
    return s;
  };
  if (limits.maxMin > 0 || limits.silentMin > 0) {
    timer = setInterval(check, watchdogEnv.tickMs);
    timer.unref();
  }
  return {
    touch: () => {
      lastEvent = watchdogEnv.now();
    },
    pause: () => {
      paused++;
    },
    resume: () => {
      if (paused > 0) paused--;
      lastEvent = watchdogEnv.now();
    },
    check,
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
