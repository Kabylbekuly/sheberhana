import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_DIGEST_SETTINGS, DIGEST_KINDS, DigestSettingsPatchSchema, DigestSettingsSchema, cronMatches, parseCron } from "@sheberhana/shared";
import type { Cron, DigestKind, DigestRun, DigestSettings } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

// Расписание сводок чата команды (SPR-47-SERVER-ROOM_DIGEST): cron автоматизаций (shared/src/automation.ts), местное
// время сервиса. Строки room_digest_settings нет — расписание по умолчанию; пустая строка — сводка выключена.
// Отметки room_digest_runs: какая минута расписания уже отправлена или пропущена.

// Схемы расписания и отметок — в общем пакете (shared/src/room-digest.ts); здесь реэкспорт для прежних импортов.
export { DIGEST_KINDS, DEFAULT_DIGEST_SETTINGS, DigestSettingsSchema, DigestSettingsPatchSchema };
export type { DigestKind, DigestSettings, DigestRun };

/** Сколько можно опоздать со сводкой (сервис был выключен): дольше — пропуск с записью в журнал. */
export const DIGEST_LATE_MS = 60 * 60_000;
/** Как далеко назад искать минуту расписания: неделя с запасом. */
export const DIGEST_LOOKBACK_MIN = 8 * 24 * 60;

type Row = Record<string, unknown>;

export function getDigestSettings(db: DatabaseSync, roomId: number): DigestSettings {
  const r = db.prepare("SELECT owner_cron, group_cron FROM room_digest_settings WHERE room_id = ?").get(roomId) as Row | undefined;
  return r ? { owner_cron: String(r.owner_cron), group_cron: String(r.group_cron) } : { ...DEFAULT_DIGEST_SETTINGS };
}

export function setDigestSettings(db: DatabaseSync, roomId: number, s: DigestSettings, time: string): DigestSettings {
  const v = DigestSettingsSchema.parse(s);
  db.prepare(
    `INSERT INTO room_digest_settings (room_id, owner_cron, group_cron, updated) VALUES (?, ?, ?, ?)
     ON CONFLICT (room_id) DO UPDATE SET owner_cron = excluded.owner_cron, group_cron = excluded.group_cron, updated = excluded.updated`,
  ).run(roomId, v.owner_cron, v.group_cron, time);
  return getDigestSettings(db, roomId);
}

export const cronOf = (s: DigestSettings, kind: DigestKind): string => (kind === "owner" ? s.owner_cron : s.group_cron);

/** Разобранный cron или null (выключено, кривая строка). */
export function parsedCron(expr: string): Cron | null {
  if (expr.trim() === "") return null;
  const r = parseCron(expr);
  return r.ok ? r.cron : null;
}

/** Последняя минута расписания не позже now и строго позже after (YYYY-MM-DD HH:MM:SS); нет — null. */
export function lastSlot(cron: Cron, now: Date, after: string | null, lookbackMin = DIGEST_LOOKBACK_MIN): string | null {
  const d = new Date(now.getTime());
  d.setSeconds(0, 0);
  for (let i = 0; i <= lookbackMin; i++) {
    const s = nowSecond(d);
    if (after !== null && s <= after) return null;
    if (cronMatches(cron, d)) return s;
    d.setMinutes(d.getMinutes() - 1);
  }
  return null;
}

/** Последняя отмеченная минута расписания сводки kind комнаты (отправлена или пропущена). */
export function lastRecordedSlot(db: DatabaseSync, roomId: number, kind: DigestKind): string | null {
  const r = db.prepare("SELECT MAX(slot) AS slot FROM room_digest_runs WHERE room_id = ? AND kind = ?").get(roomId, kind) as Row | undefined;
  return r && r.slot !== null && r.slot !== undefined ? String(r.slot) : null;
}

/** Отметить минуту расписания; false — уже отмечена (например, до перезапуска). */
export function recordDigestRun(db: DatabaseSync, r: DigestRun): boolean {
  const res = db
    .prepare("INSERT OR IGNORE INTO room_digest_runs (room_id, kind, slot, status, at, note) VALUES (?, ?, ?, ?, ?, ?)")
    .run(r.room_id, r.kind, r.slot, r.status, r.at, r.note);
  return Number(res.changes) > 0;
}

export function listDigestRuns(db: DatabaseSync, roomId: number, limit = 20): DigestRun[] {
  const rows = db
    .prepare("SELECT room_id, kind, slot, status, at, note FROM room_digest_runs WHERE room_id = ? ORDER BY slot DESC, id DESC LIMIT ?")
    .all(roomId, limit) as Row[];
  return rows.map((r) => ({
    room_id: Number(r.room_id),
    kind: String(r.kind) as DigestKind,
    slot: String(r.slot),
    status: String(r.status) as DigestRun["status"],
    at: String(r.at),
    note: String(r.note),
  }));
}
