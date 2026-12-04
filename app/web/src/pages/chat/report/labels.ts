import { locale, t } from "@/i18n";
import type { Compare } from "@sheberhana/shared";
import type { RoomMetricsRange } from "../../../api/room-metrics.ts";

// Подписи и расчёты вкладки «Отчёт» чата (docs/TEAM-CHAT.md, этап 5 «Отчёты»).

/** Отчёт чата проекта. */
export const chatReportUrl = (pid: number) => `/p/${pid}/chat/report`;

/** Номер темы из кода `BUG-12` / `T-7` (shared `topicCode`); не разобрать — null. */
export function numOfCode(code: string): number | null {
  const m = /-(\d+)$/.exec(code);
  return m ? Number(m[1]) : null;
}

/** Длительность коротко: `40 мин`, `6 ч`, `2,5 ч`, `3 дн 4 ч`; нет — «—». */
export function span(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  const s = Math.max(0, sec);
  if (s < 60) return t("<1 мин");
  if (s < 3600) return t("{n} мин", { n: Math.round(s / 60) });
  if (s < 86400) {
    const h = s / 3600;
    return h < 10 && Math.round(h * 10) % 10 !== 0
      ? t("{n} ч", { n: Number(h.toFixed(1)).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })
      : t("{n} ч", { n: Math.round(h) });
  }
  const d = Math.floor(s / 86400);
  const h = Math.round((s % 86400) / 3600);
  return h > 0 ? t("{d} дн {h} ч", { d, h }) : t("{n} дн", { n: d });
}

/** Доля 0..1 → `25%`; null — «—». */
export const share = (v: number | null): string => (v === null ? "—" : `${Math.round(v * 100)}%`);

export type Better = "up" | "down" | "none";

/** Сравнение с прошлым периодом: стрелка, разница и хорошо ли это. Не с чем сравнить — null. */
export function compare(c: Compare, fmt: (n: number) => string, better: Better): { arrow: string; text: string; tone: "good" | "bad" | "flat" } | null {
  if (c.now === null || c.was === null) return null;
  const d = c.now - c.was;
  if (Math.abs(d) < 1e-9) return { arrow: "→", text: t("как раньше"), tone: "flat" };
  const tone = better === "none" ? "flat" : (d > 0) === (better === "up") ? "good" : "bad";
  return { arrow: d > 0 ? "↑" : "↓", text: `${d > 0 ? "+" : "−"}${fmt(Math.abs(d))}`, tone };
}

export type PeriodKind = "week" | "month" | "custom";

const pad = (n: number) => String(n).padStart(2, "0");
/** День YYYY-MM-DD по местному времени. */
export const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function back(d: Date, days: number): Date {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() - days);
  return x;
}

/** Границы запроса: неделя и месяц — последние 7 и 30 дней по сегодня; свой — как выбрано (пустые поля — по умолчанию). */
export function rangeOf(kind: PeriodKind, today: Date, custom: { from: string; to: string }): RoomMetricsRange {
  if (kind === "week") return { from: dayOf(back(today, 6)), to: dayOf(today) };
  if (kind === "month") return { from: dayOf(back(today, 29)), to: dayOf(today) };
  const r: RoomMetricsRange = {};
  if (custom.from) r.from = custom.from;
  if (custom.to) r.to = custom.to;
  return r;
}

// ── Расписание сводок простым выбором «дни + время» ─────────────────────────────────────────────────────

/** Дни недели по порядку пн…вс; число — день недели cron (0 — воскресенье). */
export const WEEKDAYS: { day: number; label: string }[] = [
  { day: 1, label: t("пн") },
  { day: 2, label: t("вт") },
  { day: 3, label: t("ср") },
  { day: 4, label: t("чт") },
  { day: 5, label: t("пт") },
  { day: 6, label: t("сб") },
  { day: 0, label: t("вс") },
];

/** Простое расписание; `custom` — cron, который не сводится к «дни + время» (показывается как есть). */
export interface SimpleSchedule {
  enabled: boolean;
  days: number[];
  time: string;
  custom: string | null;
}

/** Разобрать cron `M H * * D` в «дни + время»; пусто — выключено. */
export function scheduleOf(cron: string, fallback: string): SimpleSchedule {
  const expr = cron.trim();
  if (expr === "") return { ...scheduleOf(fallback, "0 9 * * 1"), enabled: false, custom: null };
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7](?:,[0-7])*)$/.exec(expr);
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23) return { enabled: true, days: [1], time: "09:00", custom: expr };
  const days = m[3] === "*" ? [0, 1, 2, 3, 4, 5, 6] : [...new Set(m[3]!.split(",").map((d) => (Number(d) === 7 ? 0 : Number(d))))];
  return { enabled: true, days, time: `${pad(Number(m[2]))}:${pad(Number(m[1]))}`, custom: null };
}

/** Собрать cron из «дни + время»; выключено или нет дней — пустая строка. */
export function cronOf(s: Pick<SimpleSchedule, "enabled" | "days" | "time">): string {
  if (!s.enabled || s.days.length === 0) return "";
  const [h, min] = s.time.split(":").map(Number);
  const days = [...new Set(s.days)].sort((a, b) => a - b);
  return `${min ?? 0} ${h ?? 9} * * ${days.length === 7 ? "*" : days.join(",")}`;
}

/** Человеческое описание расписания: «пн–пт в 09:00». */
export function scheduleText(s: SimpleSchedule): string {
  if (!s.enabled) return t("выключена");
  if (s.custom) return t("по расписанию {schedule}", { schedule: s.custom });
  const order = WEEKDAYS.filter((w) => s.days.includes(w.day)).map((w) => w.label);
  const days = order.length === 7 ? t("каждый день") : order.join(", ");
  return t("{days} в {time}", { days, time: s.time });
}
