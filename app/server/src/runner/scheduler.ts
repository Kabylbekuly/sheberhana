// Расписание автоматизаций: проверка раз в минуту, в начале минуты (плюс секунда запаса).
// Сам тик — Automations.tick: он помнит последнюю проверенную минуту правила, поэтому лишний или
// повторный тик в ту же минуту ничего не запускает, а пропущенные минуты не догоняются.

export interface SchedulerDeps {
  tick: (d: Date) => void;
  /** Подмена времени (тесты). */
  now?: () => Date;
  /** Ошибка тика: по умолчанию — в консоль; расписание не останавливается. */
  onError?: (err: unknown) => void;
  /** Подмена таймеров (тесты): по умолчанию setTimeout/clearTimeout с unref. */
  timers?: SchedulerTimers;
}

export interface SchedulerTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: SchedulerTimers = {
  set(fn, ms) {
    const t = setTimeout(fn, ms);
    // таймер не держит процесс (тесты, остановка сервиса)
    t.unref();
    return t;
  },
  clear(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export interface Scheduler {
  /** Проверить сейчас (вне расписания). */
  runNow(): void;
  stop(): void;
}

/** До начала следующей минуты + 1 с. */
export function msToNextMinute(d: Date): number {
  return 60_000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 1000;
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const now = deps.now ?? (() => new Date());
  const onError = deps.onError ?? ((err: unknown) => console.error(`расписание автоматизаций: ${err instanceof Error ? err.message : String(err)}`));
  const timers = deps.timers ?? realTimers;
  let timer: unknown;
  let stopped = false;

  function runNow(): void {
    if (stopped) return;
    try {
      deps.tick(now());
    } catch (err) {
      onError(err);
    }
  }

  function schedule(): void {
    if (stopped) return;
    timer = timers.set(() => {
      if (stopped) return;
      runNow();
      schedule();
    }, msToNextMinute(now()));
  }

  // первая проверка — сразу: запись «пропущено» за время, пока сервис был выключен
  setImmediate(() => {
    if (!stopped) runNow();
  });
  schedule();

  return {
    runNow,
    stop(): void {
      stopped = true;
      if (timer !== undefined) timers.clear(timer);
    },
  };
}
