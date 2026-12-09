import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_SANDBOX_MODE,
  SandboxModeSchema,
  type SandboxMode,
  DEFAULT_RUN_SILENT_MINUTES,
  DEFAULT_LIVE_WAIT_MIN,
  DEFAULT_RUN_MAX_MIN,
  DEFAULT_RUN_SILENT_MIN,
  RUN_SILENT_MINUTES_MAX,
  RUN_SILENT_MINUTES_MIN,
  WatchSettingsSchema,
} from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { defaultCheckSlots, machineCores } from "../runner/check-slots.ts";

export function getSetting(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? String(row.value) : undefined;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Лимит одновременных проверок: check_slots — полные, fast_check_slots — быстрые. Без настройки (или при неверном
 * значении) — от числа ядер: полных max(2, floor(cores/5)), быстрых max(4, floor(cores/2)).
 */
export function getCheckSlots(db: DatabaseSync, kind: "full" | "fast", cores: number = machineCores()): number {
  return kind === "fast"
    ? positiveInt(getSetting(db, "fast_check_slots"), defaultCheckSlots("fast", cores))
    : positiveInt(getSetting(db, "check_slots"), defaultCheckSlots("full", cores));
}

/** Сколько сессий движка разом по умолчанию; настройка engine_concurrency перекрывает по ключам. */
export const DEFAULT_ENGINE_CONCURRENCY: Readonly<Record<string, number>> = Object.freeze({ claude: 6, codex: 3, antigravity: 2, qwen: 3 });

/**
 * Предел одновременных сессий движка по всем проектам: настройка engine_concurrency — JSON вида {"claude": 6}.
 * Ключи настройки перекрывают умолчания, неверные значения (и неверный JSON) пропускаются.
 * Движка нет ни там, ни там — undefined: без предела.
 */
export function getEngineConcurrency(db: DatabaseSync, engine: string): number | undefined {
  const raw = getSetting(db, "engine_concurrency");
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw);
      const v = parsed && typeof parsed === "object" && Object.hasOwn(parsed, engine) ? (parsed as Record<string, unknown>)[engine] : undefined;
      if (typeof v === "number" && Number.isInteger(v) && v >= 1) return v;
    } catch {
      /* неверный JSON — умолчания */
    }
  }
  return Object.hasOwn(DEFAULT_ENGINE_CONCURRENCY, engine) ? DEFAULT_ENGINE_CONCURRENCY[engine] : undefined;
}

export const MIN_FREE_MB_KEY = "min_free_mb";

/**
 * Запас памяти по умолчанию от объёма памяти машины: восьмая часть, кратно 256 МБ, от 1 до 4 ГБ.
 * 8 ГБ → 1 ГБ, 16 ГБ → 2 ГБ (как было до расчёта от памяти), 32 ГБ и больше → 4 ГБ.
 */
export function autoMinFreeMb(totalBytes: number): number {
  const eighth = totalBytes / 2 ** 20 / 8;
  return Math.min(4096, Math.max(1024, Math.round(eighth / 256) * 256));
}

/** Запас, заданный владельцем (настройка min_free_mb), МБ; нет или неверный — undefined. */
export function getMinFreeSetting(db: DatabaseSync): number | undefined {
  const n = positiveInt(getSetting(db, MIN_FREE_MB_KEY), 0);
  return n >= 1 ? n : undefined;
}

/**
 * Запас свободной памяти для допуска нового исполнителя, МБ: настройка min_free_mb, без неё — от объёма памяти
 * машины (autoMinFreeMb).
 */
export function getMinFreeMb(db: DatabaseSync, totalBytes: number = os.totalmem()): number {
  return getMinFreeSetting(db) ?? autoMinFreeMb(totalBytes);
}

/** Сохраняет запас памяти, МБ; null — убрать настройку, действует запас по умолчанию. */
export function setMinFreeMb(db: DatabaseSync, mb: number | null): void {
  if (mb === null) db.prepare("DELETE FROM settings WHERE key = ?").run(MIN_FREE_MB_KEY);
  else setSetting(db, MIN_FREE_MB_KEY, String(mb));
}

export const RUN_SILENT_MINUTES_KEY = "run_silent_minutes";

/** Через сколько минут без вывода живой запуск попадает в «Ждёт меня»: 1..1440, по умолчанию 15. */
export function getRunSilentMinutes(db: DatabaseSync): number {
  const raw = getSetting(db, RUN_SILENT_MINUTES_KEY);
  if (raw === undefined || raw.trim() === "") return DEFAULT_RUN_SILENT_MINUTES;
  const n = Number(raw);
  return Number.isInteger(n) && n >= RUN_SILENT_MINUTES_MIN && n <= RUN_SILENT_MINUTES_MAX ? n : DEFAULT_RUN_SILENT_MINUTES;
}

/** Сохраняет порог молчания запуска в минутах (1..1440); неверное значение — ошибка zod. */
export function setRunSilentMinutes(db: DatabaseSync, n: number): number {
  const { run_silent_minutes } = WatchSettingsSchema.parse({ run_silent_minutes: n });
  setSetting(db, RUN_SILENT_MINUTES_KEY, String(run_silent_minutes));
  return run_silent_minutes;
}

/** Пределы сторожа запуска исполнителя (runner/run-watchdog.ts) в настройках, мин. */
export type RunLimitKey = "run_silent_min" | "run_max_min" | "live_wait_min";

/** Предел сторожа, заданный владельцем; нет или неверный — undefined. */
export function getRunLimitSetting(db: DatabaseSync, key: RunLimitKey): number | undefined {
  const raw = getSetting(db, key);
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** Сохраняет предел сторожа, мин (0 — выключен); null — убрать настройку, действует предел по умолчанию. */
export function setRunLimit(db: DatabaseSync, key: RunLimitKey, min: number | null): void {
  if (min === null) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  else setSetting(db, key, String(min));
}

/** Предел всего запуска исполнителя, мин: настройка run_max_min, по умолчанию 120; 0 — выключен. */
export function getRunMaxMin(db: DatabaseSync): number {
  return getRunLimitSetting(db, "run_max_min") ?? DEFAULT_RUN_MAX_MIN;
}

/** Сколько живая сессия ждёт ответа владельца (окно «Терминал»), мин: настройка live_wait_min, по умолчанию 30; 0 — не ждать. */
export function getLiveWaitMin(db: DatabaseSync): number {
  return getRunLimitSetting(db, "live_wait_min") ?? DEFAULT_LIVE_WAIT_MIN;
}

/** Предел тишины запуска исполнителя (ни одного события движка), мин: настройка run_silent_min, по умолчанию 25; 0 — выключен. Не путать с run_silent_minutes (показ в «Ждёт меня»). */
export function getRunSilentLimitMin(db: DatabaseSync): number {
  return getRunLimitSetting(db, "run_silent_min") ?? DEFAULT_RUN_SILENT_MIN;
}

/** Порог перегрузки по умолчанию: нагрузка за минуту на ядро. */
export const DEFAULT_OVERLOAD_LOAD_PER_CORE = 2;

/**
 * Нагрузка за минуту на ядро, с которой машина перегружена (runner/capacity.ts): настройка overload_load_per_core,
 * по умолчанию 2 (на 12 ядрах — 24); 0 — нагрузка перегрузкой не считается; мусор — по умолчанию.
 */
export function getOverloadLoadPerCore(db: DatabaseSync): number {
  const raw = getSetting(db, "overload_load_per_core");
  if (raw === undefined || raw.trim() === "") return DEFAULT_OVERLOAD_LOAD_PER_CORE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_OVERLOAD_LOAD_PER_CORE;
}

export const SANDBOX_MODE_KEY = "sandbox_mode";

/**
 * Режим песочницы исполнителей и проверки: legacy или strict. Записи нет — legacy (по умолчанию). Неверное значение
 * в базе — ошибка, а не legacy: откат к слабому профилю при порче настройки скрыл бы, что strict не действует.
 */
export function getSandboxMode(db: DatabaseSync): SandboxMode {
  const raw = getSetting(db, SANDBOX_MODE_KEY);
  if (raw === undefined) return DEFAULT_SANDBOX_MODE;
  const parsed = SandboxModeSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`неверное значение настройки ${SANDBOX_MODE_KEY}: ${JSON.stringify(raw)}`);
  return parsed.data;
}

/** Сохраняет режим песочницы; неверное значение — ошибка zod. */
export function setSandboxMode(db: DatabaseSync, mode: SandboxMode): SandboxMode {
  const m = SandboxModeSchema.parse(mode);
  setSetting(db, SANDBOX_MODE_KEY, m);
  return m;
}

export function setSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowSecond());
}
