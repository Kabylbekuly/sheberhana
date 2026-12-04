import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_SANDBOX_MODE,
  SandboxModeSchema,
  type SandboxMode,
  DEFAULT_RUN_SILENT_MINUTES,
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

/** Запас свободной памяти для допуска нового исполнителя, МБ: настройка min_free_mb, по умолчанию 2048. */
export function getMinFreeMb(db: DatabaseSync): number {
  return positiveInt(getSetting(db, "min_free_mb"), 2048);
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

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Предел всего запуска исполнителя, мин: настройка run_max_min, по умолчанию 120; 0 — выключен. */
export function getRunMaxMin(db: DatabaseSync): number {
  return nonNegativeInt(getSetting(db, "run_max_min"), 120);
}

/** Предел тишины запуска исполнителя (ни одного события движка), мин: настройка run_silent_min, по умолчанию 25; 0 — выключен. Не путать с run_silent_minutes (показ в «Ждёт меня»). */
export function getRunSilentLimitMin(db: DatabaseSync): number {
  return nonNegativeInt(getSetting(db, "run_silent_min"), 25);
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
