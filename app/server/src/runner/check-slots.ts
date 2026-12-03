// Слоты проверок: сколько проверок одновременно может идти на машине. Полные прогоны тестов тяжёлые,
// быстрые — лёгкие, поэтому у них отдельный (больший) лимит. Ожидающие встают в очередь по порядку прихода.
// Слот полной проверки вдобавок не выдаётся, пока уже идёт полная и загрузка за минуту ≥ cores × 1.25: машина
// не перегружается, но очередь не стоит — без идущих полных слот выдаётся при любой загрузке.

import os, { availableParallelism } from "node:os";
import type { CheckSlotStats } from "@sheberhana/shared";

export type CheckKind = "full" | "fast";

/** Наименьшие умолчания слотов: на машине с малым числом ядер — не меньше этих. */
export const DEFAULT_CHECK_SLOTS = 2;
export const DEFAULT_FAST_CHECK_SLOTS = 4;

/** Число ядер машины. */
export function machineCores(): number {
  return Math.max(1, availableParallelism());
}

/** Слоты по умолчанию от числа ядер: полных max(2, floor(cores/5)), быстрых max(4, floor(cores/2)). */
export function defaultCheckSlots(kind: CheckKind, cores: number = machineCores()): number {
  return kind === "fast"
    ? Math.max(DEFAULT_FAST_CHECK_SLOTS, Math.floor(cores / 2))
    : Math.max(DEFAULT_CHECK_SLOTS, Math.floor(cores / 5));
}

/** Доля ядер: при загрузке не ниже cores × FULL_CHECK_LOAD_FACTOR вторая полная проверка ждёт. */
export const FULL_CHECK_LOAD_FACTOR = 1.25;

/** Показания загрузки для слотов полных проверок; в тестах подменяются. */
export const checkLoad = {
  /** Средняя загрузка за минуту. */
  load1: (): number => os.loadavg()[0] ?? 0,
  cores: (): number => machineCores(),
};

/** Пускает ли загрузка ещё одну проверку вида kind при running идущих: быстрые и первая полная — всегда. */
function loadAllows(kind: CheckKind, running: number): boolean {
  if (kind !== "full" || running === 0) return true;
  return checkLoad.load1() < checkLoad.cores() * FULL_CHECK_LOAD_FACTOR;
}

interface Waiter {
  grant: () => void;
}

interface Lane {
  kind: CheckKind;
  running: number;
  queue: Waiter[];
}

const lanes: Record<CheckKind, Lane> = {
  full: { kind: "full", running: 0, queue: [] },
  fast: { kind: "fast", running: 0, queue: [] },
};

/** Свободен ли слот: лимит не выбран и загрузка пускает. */
function hasRoom(lane: Lane, limit: () => number): boolean {
  return lane.running < Math.max(1, limit()) && loadAllows(lane.kind, lane.running);
}

export interface SlotTicket {
  release: () => void;
}

function defaultLimit(kind: CheckKind): number {
  return defaultCheckSlots(kind);
}

/** Сколько полных проверок ждёт слот (для допуска нового исполнителя по памяти: скоро займут её). */
export function waitingFullChecks(): number {
  return lanes.full.queue.length;
}

/** Сколько проверок идёт и сколько ждёт слот: по видам (с текущим лимитом) и итогом. */
export function checkSlotStats(limit: (kind: CheckKind) => number = defaultLimit): CheckSlotStats {
  const lane = (kind: CheckKind) => ({
    running: lanes[kind].running,
    waiting: lanes[kind].queue.length,
    limit: Math.max(1, limit(kind)),
  });
  const full = lane("full");
  const fast = lane("fast");
  return { full, fast, running: full.running + fast.running, waiting: full.waiting + fast.waiting };
}

function pump(lane: Lane, limit: () => number): void {
  while (lane.queue.length > 0 && hasRoom(lane, limit)) {
    lane.running++;
    lane.queue.shift()!.grant();
  }
}

/**
 * Дождаться свободного слота. `limit` читается заново при каждом освобождении — смена настройки
 * действует без перезапуска. `onQueued(ahead)` — один раз, если пришлось ждать: сколько проверок впереди.
 * Отмена по signal выводит из очереди и отклоняет промис.
 */
export function acquireCheckSlot(
  kind: CheckKind,
  limit: () => number,
  opts: { onQueued?: (ahead: number) => void; signal?: AbortSignal } = {},
): Promise<SlotTicket> {
  const lane = lanes[kind];
  return new Promise((resolve, reject) => {
    let released = false;
    const ticket: SlotTicket = {
      release: () => {
        if (released) return;
        released = true;
        lane.running--;
        pump(lane, limit);
      },
    };
    if (lane.queue.length === 0 && hasRoom(lane, limit)) {
      lane.running++;
      resolve(ticket);
      return;
    }
    const onAbort = () => {
      const i = lane.queue.indexOf(waiter);
      if (i >= 0) lane.queue.splice(i, 1);
      reject(new Error("aborted"));
    };
    const waiter: Waiter = {
      grant: () => {
        opts.signal?.removeEventListener("abort", onAbort);
        resolve(ticket);
      },
    };
    if (opts.signal?.aborted) return reject(new Error("aborted"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    // впереди — все, кто идёт, и все, кто уже ждёт
    opts.onQueued?.(lane.running + lane.queue.length);
    lane.queue.push(waiter);
  });
}
