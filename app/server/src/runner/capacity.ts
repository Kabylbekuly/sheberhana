import { execFile, execFileSync } from "node:child_process";
import { SMALL_MACHINE_GB } from "@sheberhana/shared";
import type { MachineState, MemoryPressure, ProcessMemorySnapshot } from "@sheberhana/shared";
import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_OVERLOAD_LOAD_PER_CORE, getEngineConcurrency, getMinFreeMb, getOverloadLoadPerCore } from "../db/settings.ts";
import { machineCores } from "./check-slots.ts";
import { readSnapshot } from "../memory/runtime.ts";
import { memoryWaitDetail } from "../memory/wait-reason.ts";

// Допуск нового исполнителя по ресурсам машины.
// Память: доступная сейчас минус оценка того, что вот-вот займут — новый агент (~0.5 ГБ на CLI) и уже
// запущенные исполнители, чей агент ещё не поднят; плюс полные проверки, ждущие слот (~1.5 ГБ на прогон).
// Остаток должен быть не меньше запаса min_free_mb.
// Перегрузка машины тоже держит старт: давление памяти высокое (macOS сама говорит, что сжимает и выгружает память)
// или нагрузка за минуту не меньше overload_load_per_core на ядро (по умолчанию 2: на 12 ядрах — 24). Обычная загрузка
// старт не держит: агент почти всё время ждёт ответа модели, а прогоны тестов держат слоты проверок (check-slots.ts).
// Заполненность подкачки не держит: после тяжёлой работы macOS часами не возвращает выгруженное, хотя машина уже в норме.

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
  /** Давление памяти по оценке системы; не знаем (не macOS, ошибка) — undefined. */
  pressure?(): MemoryPressure | undefined;
  /** Подкачка, байт; не знаем — undefined. */
  swap?(): { usedBytes: number; totalBytes: number } | undefined;
}

/** Вывод команды или undefined (ошибка, таймаут 2 с). Синхронно — только первое показание и после долгого простоя. */
function runSync(cmd: string, args: string[]): string | undefined {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 2000 });
  } catch {
    return undefined;
  }
}

function runAsync(cmd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { encoding: "utf8", timeout: 2000 }, (err, out) => resolve(err ? undefined : String(out)));
    } catch {
      resolve(undefined);
    }
  });
}

/** Показание свежее — отдаётся как есть; старше — обновляется в фоне. */
const FRESH_MS = 5000;
/** Старше этого (сервис долго не спрашивал) — снимается сразу: решение о допуске не принимается по давнему показанию. */
const STALE_MS = 60_000;

/**
 * Показание macOS из команды с фоновым обновлением (журнал помех № 15). Раньше vm_stat и sysctl запускались
 * синхронно раз в 5 с на каждом допуске и шаге сторожа; под нагрузкой они идут секундами, и всё это время сервис
 * не отвечал никому. Теперь ответ — последнее снятое показание, а устаревшее (старше 5 с) обновляется асинхронным
 * запуском, по одному за раз. Синхронно — только первое показание и после минуты без вопросов. Не macOS — undefined.
 */
function darwinReading<T>(cmd: string, args: string[], parse: (out: string | undefined) => T | undefined): () => T | undefined {
  let last: { at: number; value: T | undefined } | undefined;
  let pending = false;
  return () => {
    if (os.platform() !== "darwin") return undefined;
    const now = Date.now();
    if (!last || now - last.at >= STALE_MS) {
      last = { at: now, value: parse(runSync(cmd, args)) };
    } else if (now - last.at >= FRESH_MS && !pending) {
      pending = true;
      void runAsync(cmd, args)
        .then((out) => {
          last = { at: Date.now(), value: parse(out) };
        })
        .catch(() => undefined)
        .finally(() => {
          pending = false;
        });
    }
    return last.value;
  };
}

// macOS: os.freemem() — только совсем свободные страницы (кеш файлов считается занятым), на 16 ГБ это
// сотни мегабайт. Доступная — free + inactive + speculative + purgeable из vm_stat.
export function parseVmStat(out: string | undefined): number | undefined {
  if (!out) return undefined;
  const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 4096);
  const pages = (label: string) => Number(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
  const n = pages("free") + pages("inactive") + pages("speculative") + pages("purgeable");
  return n > 0 ? n * page : undefined;
}

/** kern.memorystatus_vm_pressure_level: 1 — норма, 2 — высокое, 4 — критическое. */
export function parsePressure(raw: string | undefined): MemoryPressure | undefined {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1) return undefined;
  return n >= 4 ? "critical" : n >= 2 ? "warn" : "normal";
}

/** vm.swapusage: «total = 5120.00M  used = 3562.94M  free = 1557.06M  (encrypted)». */
export function parseSwap(raw: string | undefined): { usedBytes: number; totalBytes: number } | undefined {
  const size = (label: string) => {
    const m = new RegExp(`${label} = ([\\d.]+)([KMG])`).exec(raw ?? "");
    return m ? Math.round(Number(m[1]) * 1024 ** (" KMG".indexOf(m[2]!))) : undefined;
  };
  const total = size("total");
  const used = size("used");
  return total !== undefined && used !== undefined ? { usedBytes: used, totalBytes: total } : undefined;
}

const vmAvailable = darwinReading("vm_stat", [], parseVmStat);
const pressureLevel = darwinReading("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], (out) => parsePressure(out?.trim()));
const swapUsage = darwinReading("sysctl", ["-n", "vm.swapusage"], (out) => parseSwap(out?.trim()));

/** Показания этой машины; команды macOS — с фоновым обновлением (darwinReading). */
export const osProbe: MachineProbe = {
  availableBytes: () => Math.max(os.freemem(), vmAvailable() ?? 0),
  load1: () => os.loadavg()[0] ?? 0,
  cores: machineCores,
  totalBytes: () => os.totalmem(),
  pressure: pressureLevel,
  swap: swapUsage,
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
  /** Давление памяти; нет — не учитывается. */
  pressure?: MemoryPressure;
  /** Порог перегрузки: нагрузка за минуту на ядро; нет — по умолчанию (2), 0 — нагрузка не учитывается. */
  loadPerCore?: number;
  /** Готовый снимок памяти процессов (только кеш) для пояснения причины; нет — без пояснения. На допуск не влияет. */
  processMemory?: ProcessMemorySnapshot;
  /** Время для возраста снимка, мс; нет — Date.now(). */
  nowMs?: number;
}

/** Что держит машину перегруженной: память (давление) или процессор (нагрузка). */
export interface Overload {
  kind: "memory" | "cpu";
  /** «давление памяти высокое — система выгружает память» или «нагрузка 31.0 на 12 ядер, порог 24». */
  what: string;
}

const round1 = (n: number) => String(Math.round(n * 10) / 10);

/** Перегружена ли машина: давление памяти высокое или критическое, или нагрузка за минуту не меньше порога; нет — null. */
export function overload(m: { load1: number; cores: number; pressure?: MemoryPressure | undefined; loadPerCore?: number | undefined }): Overload | null {
  if (m.pressure === "warn" || m.pressure === "critical") {
    const level = m.pressure === "critical" ? "критическое" : "высокое";
    return { kind: "memory", what: `давление памяти ${level} — система выгружает память в подкачку` };
  }
  const limit = (m.loadPerCore ?? DEFAULT_OVERLOAD_LOAD_PER_CORE) * m.cores;
  if (limit > 0 && m.load1 >= limit) return { kind: "cpu", what: `нагрузка ${round1(m.load1)} на ${m.cores} ядер, порог ${round1(limit)}` };
  return null;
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

/** Причина с пояснением потребителей памяти из готового снимка; без снимка — как есть. */
function withDetail(text: string, i: AdmitInput, kind: "memory" | "cpu"): string {
  if (!i.processMemory) return text;
  const detail = memoryWaitDetail(i.processMemory, i.nowMs ?? Date.now(), kind);
  return detail ? `${text}; ${detail}` : text;
}

/** Допуск по показаниям: нужная память и причина отказа. Сначала память, потом перегрузка машины. */
export function admitCheck(i: AdmitInput): AdmitCheck {
  const freeMb = i.availableBytes / 2 ** 20;
  const needMb = i.minFreeMb + AGENT_MB * (Math.max(0, i.pendingAgents) + 1) + FULL_CHECK_MB * Math.max(0, i.waitingFullChecks);
  const needBytes = Math.round(needMb * 2 ** 20);
  if (freeMb < needMb) {
    const text = `ждёт памяти: свободно ${gb(freeMb)}, нужно ${gb(needMb)} (запас ${gb(i.minFreeMb)})`;
    const full = i.totalBytes ? `${text}; ${memoryHint(i.totalBytes)}` : text;
    return { needBytes, blocker: { kind: "memory", text: withDetail(full, i, "memory") } };
  }
  const busy = overload(i);
  if (busy) return { needBytes, blocker: { kind: busy.kind, text: withDetail(`ждёт разгрузки машины: ${busy.what}`, i, busy.kind) } };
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
  processMemory: ProcessMemorySnapshot = readSnapshot(),
): AdmitInput {
  const total = probe.totalBytes?.();
  const pressure = probe.pressure?.();
  return {
    availableBytes: probe.availableBytes(),
    load1: probe.load1(),
    cores: probe.cores(),
    minFreeMb: getMinFreeMb(db, total),
    ...(total ? { totalBytes: total } : {}),
    ...counts,
    ...(pressure ? { pressure } : {}),
    loadPerCore: getOverloadLoadPerCore(db),
    processMemory,
  };
}

/** Перегрузка машины сейчас по показаниям и порогу из настроек; в норме — null. */
export function machineOverload(db: DatabaseSync, probe: MachineProbe): Overload | null {
  return overload({ load1: probe.load1(), cores: probe.cores(), pressure: probe.pressure?.(), loadPerCore: getOverloadLoadPerCore(db) });
}

/** Состояние машины для сайта: нагрузка и порог, давление памяти, подкачка, перегрузка. */
export function machineState(db: DatabaseSync, probe: MachineProbe): MachineState {
  const load1 = Math.max(0, probe.load1());
  const cores = Math.max(1, probe.cores());
  const pressure = probe.pressure?.();
  const swap = probe.swap?.();
  const busy = overload({ load1, cores, pressure, loadPerCore: getOverloadLoadPerCore(db) });
  return {
    load1,
    cores,
    load_limit: getOverloadLoadPerCore(db) * cores,
    pressure: pressure ?? null,
    ...(swap ? { swap_used_bytes: swap.usedBytes, swap_total_bytes: swap.totalBytes } : {}),
    overloaded: busy ? busy.what : null,
  };
}

/** Допуск по показаниям машины и настройкам базы. */
export function admitNow(
  db: DatabaseSync,
  probe: MachineProbe,
  counts: { pendingAgents: number; waitingFullChecks: number },
  processMemory?: ProcessMemorySnapshot,
): string | null {
  return admitBlocker(admitInput(db, probe, counts, processMemory));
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
