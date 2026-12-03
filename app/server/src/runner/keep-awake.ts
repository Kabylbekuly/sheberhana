import { spawn as nodeSpawn } from "node:child_process";

// Не давать компьютеру засыпать, пока есть работа: живой исполнитель, проверка или слияние.
// Счётчик удержаний: при первом — один `caffeinate -i -w <pid сервиса>`, при снятии последнего — гасим.
// -w: caffeinate сам выйдет, если сервис упал. Не macOS или SHEBERHANA_NO_CAFFEINATE=1 — ничего не делаем.

export interface AwakeChild {
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", fn: () => void): unknown;
  on(event: "error", fn: (err: Error) => void): unknown;
}

export interface KeepAwakeDeps {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  /** pid процесса, за которым следит caffeinate (-w); по умолчанию — сервис. */
  pid?: number;
  spawn?: (cmd: string, args: string[]) => AwakeChild;
}

export interface KeepAwake {
  /** Взять удержание; вернуть функцию снятия (повторный вызов — без эффекта). */
  hold(): () => void;
  /** Удержать на время работы промиса. */
  during<T>(work: () => Promise<T>): Promise<T>;
  /** Сколько удержаний сейчас. */
  holds(): number;
  /** Жив ли caffeinate. */
  active(): boolean;
  /** Погасить caffeinate и сбросить удержания (закрытие сервиса). */
  shutdown(): void;
}

function defaultSpawn(cmd: string, args: string[]): AwakeChild {
  const child = nodeSpawn(cmd, args, { stdio: "ignore" });
  // не держит цикл событий сервиса: живёт ровно пока жив сервис или пока не погасим
  child.unref();
  return child;
}

export function createKeepAwake(deps: KeepAwakeDeps = {}): KeepAwake {
  const spawn = deps.spawn ?? defaultSpawn;
  let count = 0;
  let child: AwakeChild | null = null;

  const enabled = () => {
    const env = deps.env ?? process.env;
    return (deps.platform ?? process.platform) === "darwin" && env.SHEBERHANA_NO_CAFFEINATE !== "1";
  };

  function up(): void {
    if (child || !enabled()) return;
    try {
      const c = spawn("caffeinate", ["-i", "-w", String(deps.pid ?? process.pid)]);
      c.on("exit", () => {
        if (child === c) child = null;
      });
      // нет caffeinate — работаем как раньше, без удержания
      c.on("error", () => {
        if (child === c) child = null;
      });
      child = c;
    } catch {
      child = null;
    }
  }

  function down(): void {
    const c = child;
    child = null;
    if (!c) return;
    try {
      c.kill("SIGTERM");
    } catch {
      /* уже вышел */
    }
  }

  function hold(): () => void {
    count++;
    if (count === 1) up();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      count = Math.max(0, count - 1);
      if (count === 0) down();
    };
  }

  return {
    hold,
    async during<T>(work: () => Promise<T>): Promise<T> {
      const release = hold();
      try {
        return await work();
      } finally {
        release();
      }
    },
    holds: () => count,
    active: () => child !== null,
    shutdown(): void {
      count = 0;
      down();
    },
  };
}

/** Общий на сервис: один caffeinate на процесс. */
export const keepAwake: KeepAwake = createKeepAwake();

/** Сон между двумя шагами длиннее этого — пишем в журнал задачи. */
export const SLEEP_NOTE_MS = 10 * 60_000;

export interface ClockSample {
  /** Настенное время, мс. */
  wall: number;
  /** Монотонное время, мс: во сне компьютера не идёт. */
  mono: number;
}

export const systemClock = (): ClockSample => ({ wall: Date.now(), mono: performance.now() });

/**
 * Следить за сном между шагами: `tick()` возвращает, сколько минут компьютер спал с прошлого шага,
 * если настенные часы ушли вперёд монотонных больше чем на `thresholdMs`; иначе null.
 */
export function createSleepWatch(clock: () => ClockSample = systemClock, thresholdMs = SLEEP_NOTE_MS) {
  let prev = clock();
  return {
    tick(): number | null {
      const cur = clock();
      const gap = cur.wall - prev.wall - (cur.mono - prev.mono);
      prev = cur;
      return gap > thresholdMs ? Math.round(gap / 60_000) : null;
    },
  };
}
