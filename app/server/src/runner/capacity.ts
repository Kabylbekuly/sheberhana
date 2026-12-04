import { execFileSync } from "node:child_process";
import { SMALL_MACHINE_GB } from "@sheberhana/shared";
import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { getEngineConcurrency, getMinFreeMb } from "../db/settings.ts";
import { machineCores } from "./check-slots.ts";

// Допуск нового исполнителя по ресурсам машины.
// Память: доступная сейчас минус оценка того, что вот-вот займут — новый агент (~0.5 ГБ на CLI) и уже
// запущенные исполнители, чей агент ещё не поднят; плюс полные проверки, ждущие слот (~1.5 ГБ на прогон).
// Остаток должен быть не меньше запаса min_free_mb. Процессор старт не держит: агент почти всё время ждёт ответа
// модели, а загрузку дают прогоны тестов — их держат слоты проверок (check-slots.ts).

/** Оценка памяти живого CLI-агента, МБ. */
export const AGENT_MB = 512;
/** Оценка памяти идущей полной проверки, МБ. */
export const FULL_CHECK_MB = 1536;

/** Показания машины; в тестах подменяются. */
export interface MachineProbe {
  /** Доступная память, байт. */
  availableBytes(): number;
  /** Средняя загрузка за минуту. */
  load1(): number;
  cores(): number;
  /** Вся память машины, байт; нет — запас по умолчанию от памяти этой машины (os.totalmem). */
  totalBytes?(): number;
}

// macOS: os.freemem() — только совсем свободные страницы (кеш файлов считается занятым), на 16 ГБ это
// сотни мегабайт. Доступная — free + inactive + speculative + purgeable из vm_stat.
function darwinAvailable(): number | undefined {
  try {
    const out = execFileSync("vm_stat", { encoding: "utf8", timeout: 2000 });
    const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 4096);
    const pages = (label: string) => Number(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
    const n = pages("free") + pages("inactive") + pages("speculative") + pages("purgeable");
    return n > 0 ? n * page : undefined;
  } catch {
    return undefined;
  }
}

let cached: { at: number; bytes: number } | undefined;

/** Показания этой машины; доступная память кешируется на 5 с. */
export const osProbe: MachineProbe = {
  availableBytes() {
    const now = Date.now();
    if (cached && now - cached.at < 5000) return cached.bytes;
    const free = os.freemem();
    const bytes = os.platform() === "darwin" ? Math.max(free, darwinAvailable() ?? 0) : free;
    cached = { at: now, bytes };
    return bytes;
  },
  load1: () => os.loadavg()[0] ?? 0,
  cores: machineCores,
  totalBytes: () => os.totalmem(),
};

export interface AdmitInput {
  availableBytes: number;
  load1: number;
  cores: number;
  /** Запас свободной памяти, МБ. */
  minFreeMb: number;
  /** Вся память машины, байт; есть — отказ подсказывает, где поменять запас. */
  totalBytes?: number;
  /** Исполнители, чей агент ещё не поднят (память ещё не видна). */
  pendingAgents: number;
  /** Полные проверки, ждущие слот. */
  waitingFullChecks: number;
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} ГБ`;

/** Машина с памятью не больше этой (ГБ) — маленькая: отказ прямо говорит, что памяти мало. */
/** Где на сайте меняется запас памяти. */
export const MEMORY_SETTINGS_PATH = "«Настройки → Движки → Память машины»";

/** Подсказка к отказу «ждёт памяти»: сколько памяти на машине и что сделать. */
export function memoryHint(totalBytes: number): string {
  const total = Math.round(totalBytes / 2 ** 30);
  const what = `закройте лишние программы или уменьшите запас: ${MEMORY_SETTINGS_PATH}`;
  return total <= SMALL_MACHINE_GB ? `на машине всего ${total} ГБ памяти — ${what}` : `на машине ${total} ГБ памяти — ${what}`;
}

/**
 * Разбор допуска: сколько памяти нужно, и что не пускает; blocker null — можно. Вид cpu остаётся в типе ради
 * совместимости схемы ответа (сайт держит Record по нему), но допуск его не выдаёт.
 */
export interface AdmitCheck {
  /** Сколько памяти нужно свободной для нового исполнителя, байт (запас + агенты + ждущие полные проверки). */
  needBytes: number;
  blocker: { kind: "memory" | "cpu"; text: string } | null;
}

/** Допуск по показаниям: нужная память и причина отказа. Загрузка процессора (load1) старт не держит. */
export function admitCheck(i: AdmitInput): AdmitCheck {
  const freeMb = i.availableBytes / 2 ** 20;
  const needMb = i.minFreeMb + AGENT_MB * (Math.max(0, i.pendingAgents) + 1) + FULL_CHECK_MB * Math.max(0, i.waitingFullChecks);
  const needBytes = Math.round(needMb * 2 ** 20);
  if (freeMb < needMb) {
    const text = `ждёт памяти: свободно ${gb(freeMb)}, нужно ${gb(needMb)} (запас ${gb(i.minFreeMb)})`;
    return { needBytes, blocker: { kind: "memory", text: i.totalBytes ? `${text}; ${memoryHint(i.totalBytes)}` : text } };
  }
  return { needBytes, blocker: null };
}

/** Почему новый исполнитель сейчас не стартует; null — можно. */
export function admitBlocker(i: AdmitInput): string | null {
  return admitCheck(i).blocker?.text ?? null;
}

/** Показания машины и настройки базы — вход допуска. */
export function admitInput(
  db: DatabaseSync,
  probe: MachineProbe,
  counts: { pendingAgents: number; waitingFullChecks: number },
): AdmitInput {
  const total = probe.totalBytes?.();
  return {
    availableBytes: probe.availableBytes(),
    load1: probe.load1(),
    cores: probe.cores(),
    minFreeMb: getMinFreeMb(db, total),
    ...(total ? { totalBytes: total } : {}),
    ...counts,
  };
}

/** Допуск по показаниям машины и настройкам базы. */
export function admitNow(
  db: DatabaseSync,
  probe: MachineProbe,
  counts: { pendingAgents: number; waitingFullChecks: number },
): string | null {
  return admitBlocker(admitInput(db, probe, counts));
}

// --- Предел одновременных сессий движка (настройка engine_concurrency), общий на процесс сервиса: все проекты.
// Сессию занимает исполнитель в момент взятия задачи (синхронно с выбором, без await между ними — два исполнителя
// не превысят предел) и отпускает после запуска агента. Проверка занимает сессию только на время запуска.

const sessions = new Map<string, number>();
const freeListeners = new Set<(engine: string) => void>();

/** Сколько сессий движка занято сейчас (без движка — всех). */
export function engineSessions(engine?: string): number {
  if (engine !== undefined) return sessions.get(engine) ?? 0;
  let n = 0;
  for (const v of sessions.values()) n += v;
  return n;
}

/** Занять сессию движка; возвращает освобождение (повторный вызов ничего не делает). */
export function holdEngine(engine: string): () => void {
  sessions.set(engine, engineSessions(engine) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = engineSessions(engine) - 1;
    if (n > 0) sessions.set(engine, n);
    else sessions.delete(engine);
    for (const fn of [...freeListeners]) {
      try {
        fn(engine);
      } catch (err) {
        console.error(`освобождение сессии ${engine}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
}

/** Занятая сессия, которую можно перенести на другой движок. */
export interface EngineHold {
  /** Движок, чья сессия занята. */
  engine: string;
  /** Отпустить сессию (повторный вызов ничего не делает). */
  release(): void;
  /**
   * Перенести сессию на другой движок (выбор агента увёл задачу на него); тот же — ничего. С базой — по пределу
   * engine_concurrency: другой движок занят — сессия остаётся прежней, возвращается причина; null — перенесено.
   */
  move(engine: string, db?: DatabaseSync): string | null;
}

/** Занять сессию движка с возможностью переноса. */
export function engineHold(engine: string): EngineHold {
  let release = holdEngine(engine);
  const h: EngineHold = {
    engine,
    release: () => release(),
    move(e, db) {
      if (e === h.engine) return null;
      const busy = db ? engineBusy(db, e) : null;
      if (busy) return busy;
      release();
      h.engine = e;
      release = holdEngine(e);
      return null;
    },
  };
  return h;
}

/** Подписка на освобождение сессии любого движка; возвращает отписку. */
export function onEngineFree(fn: (engine: string) => void): () => void {
  freeListeners.add(fn);
  return () => {
    freeListeners.delete(fn);
  };
}

/** Почему новую сессию движка начать нельзя: «ждёт движок claude: 6/6»; null — можно (или предела нет). */
export function engineBusy(db: DatabaseSync, engine: string): string | null {
  const max = getEngineConcurrency(db, engine);
  if (max === undefined) return null;
  const n = engineSessions(engine);
  return n >= max ? `ждёт движок ${engine}: ${n}/${max}` : null;
}

/**
 * Занятость движков «N из предела»: перечисленные движки и все, у кого сейчас есть сессии, по имени.
 * limit нет — у движка нет предела engine_concurrency.
 */
export function engineLoad(db: DatabaseSync, names: Iterable<string>): { engine: string; busy: number; limit?: number }[] {
  const all = new Set([...names, ...sessions.keys()]);
  return [...all].sort().map((engine) => {
    const limit = getEngineConcurrency(db, engine);
    return { engine, busy: engineSessions(engine), ...(limit !== undefined ? { limit } : {}) };
  });
}

/** Опрос при ожидании движка, мс: не чаще раза в 30 с — на случай, если предел подняли в настройках. */
export const ENGINE_POLL_MS = 30_000;

/** Ждать освобождения сессии любого движка, но не дольше `ms`; отмена прерывает. */
export function waitEngineFree(signal: AbortSignal, ms = ENGINE_POLL_MS): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      off();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const off = onEngineFree(done);
    signal.addEventListener("abort", done, { once: true });
  });
}
