import type { DatabaseSync } from "node:sqlite";
import { nowSecond } from "../core/time.ts";
import { getSetting, setSetting } from "./settings.ts";

// Сбойные движки: после сбоя окружения движок (или пара движок/модель) на время не берётся —
// запасная цепочка и автопилот пропускают его до конца срока. Хранение — ключи settings с префиксом
// engine_fault. (без миграции), образец — отказы по лимиту в db/quota.ts.

/** Срок по умолчанию, на который движок помечается сбойным: 30 минут. */
export const ENGINE_FAULT_MS = 30 * 60_000;

const PREFIX = "engine_fault.";
/** Ключ пометки: движок без модели — `engine_fault.<engine>/`, пара — `engine_fault.<engine>/<model>`. */
const faultKey = (engine: string, model?: string | null): string => `${PREFIX}${engine}/${model ?? ""}`;

export interface EngineFault {
  engine: string;
  /** Нет модели — сбой всего движка; есть — только этой пары движок/модель. */
  model?: string;
  reason: string;
  time: string;
  until: string;
}

function parseFault(raw: string | undefined): EngineFault | undefined {
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<EngineFault>;
    if (
      v && typeof v === "object" &&
      typeof v.engine === "string" && typeof v.reason === "string" &&
      typeof v.time === "string" && typeof v.until === "string" &&
      (v.model === undefined || typeof v.model === "string")
    ) {
      return { engine: v.engine, ...(v.model !== undefined ? { model: v.model } : {}), reason: v.reason, time: v.time, until: v.until };
    }
  } catch {
    /* битая запись пропускается, как отказы по лимиту */
  }
  return undefined;
}

/** Пометить движок/модель сбойным; новая пометка той же пары перезаписывает прежнюю. until по умолчанию — now + ENGINE_FAULT_MS. */
export function markEngineFault(
  db: DatabaseSync,
  f: { engine: string; model?: string | null; reason: string; until?: string },
  now: Date = new Date(),
): EngineFault {
  const fault: EngineFault = {
    engine: f.engine,
    ...(f.model ? { model: f.model } : {}),
    reason: f.reason,
    time: nowSecond(now),
    until: f.until ?? nowSecond(new Date(now.getTime() + ENGINE_FAULT_MS)),
  };
  setSetting(db, faultKey(fault.engine, fault.model), JSON.stringify(fault));
  return fault;
}

/** Снять пометку движка (без модели) или пары движок/модель; возвращает, была ли пометка. */
export function clearEngineFault(db: DatabaseSync, engine: string, model?: string | null): boolean {
  const key = faultKey(engine, model);
  if (getSetting(db, key) === undefined) return false;
  db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  return true;
}

/** Все сохранённые пометки (битые пропускаются), по порядку `time` от новых. */
export function listEngineFaults(db: DatabaseSync): EngineFault[] {
  const rows = db.prepare("SELECT key, value FROM settings WHERE substr(key, 1, ?) = ? ORDER BY key").all(PREFIX.length, PREFIX);
  const faults: EngineFault[] = [];
  for (const row of rows) {
    const f = parseFault(String(row.value));
    if (f) faults.push(f);
  }
  return faults.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

/** Пометки, которые ещё действуют: until > now. */
export function activeEngineFaults(db: DatabaseSync, now: Date = new Date()): EngineFault[] {
  const n = nowSecond(now);
  return listEngineFaults(db).filter((f) => f.until > n);
}

/**
 * Движок (или пара движок/модель) сейчас сбойный: действует пометка всего движка или точная пометка этой пары.
 * Пометка другой модели того же движка не задевает пару; без модели — только пометка всего движка.
 */
export function engineFaulty(db: DatabaseSync, engine: string, model?: string | null, now: Date = new Date()): boolean {
  const m = model ?? undefined;
  return activeEngineFaults(db, now).some((f) => f.engine === engine && (f.model === undefined || f.model === m));
}
