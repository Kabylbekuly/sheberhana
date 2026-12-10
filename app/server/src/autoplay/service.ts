import type { DatabaseSync } from "node:sqlite";
import { AUTOPLAY_EVENING, AutoplayStateSchema, isValidIsoWithZone } from "@sheberhana/shared";
import type { AutoplayState, AutoplayUpdate } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { withTx } from "../db/tx.ts";
import { autoplayUntilKey, getProject, updateProject } from "../db/projects.ts";
import { eveningUntil } from "../look-around/rules.ts";

// Автоплей со сроком. Флаг auto_start лежит в projects, срок — в settings.autoplay_until:<pid> (ISO UTC).
// Флаг и срок пишутся одной транзакцией; любое явное изменение auto_start через updateProject (в том числе старый
// PATCH проекта) срок стирает. Просрочку снимают таймер API (expireDue) и createAutoStart.kick (перед запуском).

const KEY_PREFIX = "autoplay_until:";
/** Ключ состояния Осмотра (look-around/service.ts STATE_KEY): здесь он нужен только для переноса старых сроков. */
const LOOK_STATE_KEY = "look_around_state";

const iso = (d: Date): string => d.toISOString().replace(/\.000Z$/, "Z");

/** Срок проекта; нет записи — null; запись не читается как время — NaN (считается истёкшей: автоплей не остаётся включённым). */
function readUntilMs(db: DatabaseSync, projectId: number): number | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(autoplayUntilKey(projectId));
  if (!row) return null;
  const raw = String(row.value);
  return isValidIsoWithZone(raw) ? new Date(raw).getTime() : Number.NaN;
}

/** Состояние автоплея проекта; нет проекта — not_found. */
export function getAutoplay(db: DatabaseSync, projectId: number): AutoplayState {
  const p = getProject(db, projectId);
  if (!p) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  const ms = p.auto_start ? readUntilMs(db, projectId) : null;
  return AutoplayStateSchema.parse({ enabled: p.auto_start, until: ms === null || Number.isNaN(ms) ? null : iso(new Date(ms)) });
}

/** Срок из запроса: evening — прежний расчёт Осмотра, иначе ISO со смещением строго в будущем. */
export function resolveUntil(update: AutoplayUpdate, now: Date): Date | null {
  if (!update.enabled || update.until === undefined) return null;
  if (update.until === AUTOPLAY_EVENING) return eveningUntil(now);
  if (!isValidIsoWithZone(update.until)) throw new BoardError("bad_request", "Неверные поля — until: ISO 8601 с Z или смещением либо evening");
  const d = new Date(update.until);
  if (Number.isNaN(d.getTime()) || d.getTime() <= now.getTime()) {
    throw new BoardError("bad_request", "Неверные поля — until: срок должен быть в будущем");
  }
  return d;
}

/** Включить/выключить автоплей; enabled и срок — одной транзакцией. Неверный срок — 400 до любой записи. */
export function setAutoplay(db: DatabaseSync, projectId: number, update: AutoplayUpdate, now: Date): AutoplayState {
  if (!getProject(db, projectId)) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  const until = resolveUntil(update, now);
  withTx(db, () => {
    updateProject(db, projectId, { auto_start: update.enabled }); // стирает прежний срок
    if (until) {
      db.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(autoplayUntilKey(projectId), iso(until), nowSecond(now));
    }
  });
  return getAutoplay(db, projectId);
}

/** Срок проекта наступил (граница включительно) либо запись нечитаема; без срока — false. Ничего не пишет. */
export function autoplayLapsed(db: DatabaseSync, projectId: number, now: Date): boolean {
  const ms = readUntilMs(db, projectId);
  return ms !== null && !(ms > now.getTime());
}

/** Снять просроченный срок проекта: auto_start = false и очистка записи одной транзакцией. true — выключили. */
export function expireProject(db: DatabaseSync, projectId: number, now: Date): boolean {
  return withTx(db, () => {
    if (!autoplayLapsed(db, projectId, now)) return false;
    if (getProject(db, projectId)) updateProject(db, projectId, { auto_start: false });
    else db.prepare("DELETE FROM settings WHERE key = ?").run(autoplayUntilKey(projectId));
    return true;
  });
}

/**
 * Проход таймера: снять все просроченные сроки. Сбой одного проекта пишется в журнал и не теряет срок
 * (запись остаётся — следующий проход повторит), остальные проекты не страдают. Возвращает выключенные проекты.
 */
export function expireDue(db: DatabaseSync, now: Date): number[] {
  const rows = db.prepare("SELECT key FROM settings WHERE key LIKE ?").all(`${KEY_PREFIX}%`) as { key: string }[];
  const off: number[] = [];
  for (const { key } of rows) {
    const pid = Number(key.slice(KEY_PREFIX.length));
    if (!Number.isSafeInteger(pid)) continue;
    try {
      if (expireProject(db, pid, now)) off.push(pid);
    } catch (e) {
      console.error(`автоплей: не удалось выключить проект ${pid} по сроку: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return off;
}

/**
 * Перенос сроков автоплея, которые Осмотр прежде хранил в look_around_state.untils: срок встаёт в
 * settings.autoplay_until:<pid>, если автоплей проекта включён и нового срока ещё нет; записи autoplay из untils
 * удаляются (сроки автопилота и прочие поля сохраняются). Идемпотентно. Возвращает число перенесённых сроков.
 */
export function migrateLookUntils(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(LOOK_STATE_KEY);
  if (!row) return 0;
  let state: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(String(row.value));
    if (typeof v !== "object" || v === null || Array.isArray(v)) return 0;
    state = v as Record<string, unknown>;
  } catch {
    return 0;
  }
  if (!Array.isArray(state.untils)) return 0;
  const untils = state.untils as { kind?: unknown; project_id?: unknown; until?: unknown }[];
  if (!untils.some((u) => u?.kind === "autoplay")) return 0;
  return withTx(db, () => {
    let moved = 0;
    for (const u of untils) {
      if (u?.kind !== "autoplay" || typeof u.project_id !== "number" || typeof u.until !== "string") continue;
      const p = getProject(db, u.project_id);
      if (!p?.auto_start || readUntilMs(db, u.project_id) !== null) continue;
      const d = new Date(u.until.replace(" ", "T")); // как писал Осмотр: местное время
      if (Number.isNaN(d.getTime())) continue;
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(autoplayUntilKey(u.project_id), iso(d), nowSecond());
      moved++;
    }
    state.untils = untils.filter((u) => u?.kind !== "autoplay");
    db.prepare("UPDATE settings SET value = ? WHERE key = ?").run(JSON.stringify(state), LOOK_STATE_KEY);
    return moved;
  });
}
