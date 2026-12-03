import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { nowSecond } from "../core/time.ts";

// Сроки напоминаний и рабочие часы комнаты (SPR-46-SERVER-REMINDERS). Сроки считаются только в рабочих часах
// комнаты (по умолчанию пн–пт 9–19, часовой пояс сервиса); «день» — один рабочий день (work_end − work_start часов).
// Явный срок темы (due) — календарное время: дата без часа — конец рабочего дня этой даты.
// Те же рабочие часы меряют длительности в метриках чата (workSecondsBetween, SPR-50-SERVER-METRICS_WORK_HOURS).

export const ReminderSettingsSchema = z
  .object({
    signal_hours: z.number().positive().max(1000),
    author_days: z.number().positive().max(100),
    retest_days: z.number().positive().max(100),
    task_days: z.number().positive().max(100),
    conclusion_days: z.number().positive().max(100),
    work_start: z.number().int().min(0).max(23),
    work_end: z.number().int().min(1).max(24),
    /** Дни недели ISO одной строкой цифр: 1 — понедельник … 7 — воскресенье. */
    work_days: z.string().regex(/^[1-7]{1,7}$/),
  })
  .refine((s) => s.work_end > s.work_start, { message: "конец рабочего дня раньше начала" });
export type ReminderSettings = z.infer<typeof ReminderSettingsSchema>;

export const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  signal_hours: 4,
  author_days: 2,
  retest_days: 1,
  task_days: 3,
  conclusion_days: 1,
  work_start: 9,
  work_end: 19,
  work_days: "12345",
};

type Row = Record<string, unknown>;

/** Настройки комнаты; строки нет — по умолчанию. */
export function getReminderSettings(db: DatabaseSync, roomId: number): ReminderSettings {
  const r = db.prepare("SELECT * FROM room_reminder_settings WHERE room_id = ?").get(roomId) as Row | undefined;
  if (!r) return { ...DEFAULT_REMINDER_SETTINGS };
  return ReminderSettingsSchema.parse({
    signal_hours: Number(r.signal_hours),
    author_days: Number(r.author_days),
    retest_days: Number(r.retest_days),
    task_days: Number(r.task_days),
    conclusion_days: Number(r.conclusion_days),
    work_start: Number(r.work_start),
    work_end: Number(r.work_end),
    work_days: String(r.work_days),
  });
}

/** Сохранить настройки комнаты целиком (уже проверенные схемой). */
export function setReminderSettings(db: DatabaseSync, roomId: number, s: ReminderSettings, time: string): ReminderSettings {
  const v = ReminderSettingsSchema.parse(s);
  db.prepare(
    `INSERT INTO room_reminder_settings (room_id, signal_hours, author_days, retest_days, task_days, conclusion_days, work_start, work_end, work_days, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (room_id) DO UPDATE SET signal_hours = excluded.signal_hours, author_days = excluded.author_days,
       retest_days = excluded.retest_days, task_days = excluded.task_days, conclusion_days = excluded.conclusion_days,
       work_start = excluded.work_start, work_end = excluded.work_end, work_days = excluded.work_days, updated = excluded.updated`,
  ).run(roomId, v.signal_hours, v.author_days, v.retest_days, v.task_days, v.conclusion_days, v.work_start, v.work_end, v.work_days, time);
  return v;
}

/** Длина рабочего дня комнаты, часов. */
export const dayHours = (s: ReminderSettings) => s.work_end - s.work_start;

export function parseTime(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
  return Number.isNaN(d.getTime()) ? null : d;
}

const isoDay = (d: Date) => (d.getDay() === 0 ? 7 : d.getDay());
const isWorkDay = (s: ReminderSettings, d: Date) => s.work_days.includes(String(isoDay(d)));
const at = (d: Date, hour: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, 0, 0);

function nextWorkStart(s: ReminderSettings, d: Date): Date {
  const n = at(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1), s.work_start);
  for (let i = 0; i < 8 && !isWorkDay(s, n); i++) n.setDate(n.getDate() + 1);
  return n;
}

/** Время через hours рабочих часов комнаты от start (YYYY-MM-DD HH:MM:SS). */
export function addWorkHours(s: ReminderSettings, start: string, hours: number): string {
  let cur = parseTime(start);
  if (!cur) throw new Error(`время не в формате YYYY-MM-DD HH:MM:SS: ${start.slice(0, 40)}`);
  let left = Math.round(hours * 60);
  for (let guard = 0; guard < 10_000; guard++) {
    if (!isWorkDay(s, cur) || cur.getHours() >= s.work_end) {
      cur = nextWorkStart(s, cur);
      continue;
    }
    if (cur.getHours() < s.work_start) cur = at(cur, s.work_start);
    const avail = Math.floor((at(cur, s.work_end).getTime() - cur.getTime()) / 60_000);
    if (left <= avail) return nowSecond(new Date(cur.getTime() + left * 60_000));
    left -= avail;
    cur = nextWorkStart(s, cur);
  }
  throw new Error("рабочие часы: слишком далеко");
}

/**
 * Рабочие секунды комнаты между моментами a и b (YYYY-MM-DD HH:MM:SS): пересечение [a, b) с рабочими часами
 * рабочих дней; обратный порядок или кривая строка — 0. Целые недели внутри — одним шагом (долгие ожидания не тормозят).
 */
export function workSecondsBetween(s: ReminderSettings, a: string, b: string): number {
  const from = parseTime(a);
  const to = parseTime(b);
  if (!from || !to || to <= from) return 0;
  const perWeek = new Set(s.work_days).size * dayHours(s) * 3600;
  const lastDay = new Date(to.getFullYear(), to.getMonth(), to.getDate());
  let day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  let total = 0;
  for (let first = true; day <= lastDay; first = false) {
    const week = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 7);
    if (!first && week <= lastDay) {
      // семь дней целиком между from и to
      total += perWeek;
      day = week;
      continue;
    }
    if (isWorkDay(s, day)) {
      const lo = Math.max(from.getTime(), at(day, s.work_start).getTime());
      const hi = Math.min(to.getTime(), at(day, s.work_end).getTime());
      if (hi > lo) total += (hi - lo) / 1000;
    }
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  }
  return total;
}

/** Явный срок темы: дата — конец рабочего дня, дата и время — как есть; не разобрать — null. */
export function dueTime(s: ReminderSettings, due: string | null | undefined): string | null {
  if (!due) return null;
  const t = due.trim();
  const d = parseTime(t);
  if (!d) return null;
  return nowSecond(/^\d{4}-\d{2}-\d{2}$/.test(t) ? at(d, s.work_end) : d);
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(".", ","));

/** «4 ч», «1 день», «2 дня», «6 дней» — сколько рабочего времени прошло. */
export function spanText(hours: number, s: ReminderSettings): string {
  const day = dayHours(s);
  if (hours < day) return `${num(Math.round(hours * 10) / 10)} ч`;
  const days = Math.round((hours / day) * 10) / 10;
  return `${num(days)} ${Number.isInteger(days) ? plural(days, "день", "дня", "дней") : "дня"}`;
}
