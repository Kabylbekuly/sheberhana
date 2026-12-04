import type { HomeDayCounts, HomeDayPoint } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Счётчики строки дня по порядку; подпись — русская строка, ключ словаря: переводится при показе. */
export const DAY_KEYS = [
  ["merged", "влито"],
  ["taken", "взято"],
  ["created", "создано"],
  ["held", "на паузе"],
] as const;

/** «влито 11 · взято 18 · создано 24 · на паузе 4». */
export const dayCountsText = (c: HomeDayCounts): string => DAY_KEYS.map(([k, label]) => `${t(label)} ${c[k]}`).join(" · ");

/** Разница с вчера: «↑2», «↓1», «так же». */
export function deltaText(today: number, yesterday: number): { sign: "↑" | "↓" | ""; text: string; dir: "up" | "down" | "same" } {
  const d = today - yesterday;
  if (d > 0) return { sign: "↑", text: String(d), dir: "up" };
  if (d < 0) return { sign: "↓", text: String(-d), dir: "down" };
  return { sign: "", text: t("так же"), dir: "same" };
}

/** «42 мин», «1 ч 05 мин»; нет данных — «—». */
export function minutesText(min: number | null): string {
  if (min === null) return "—";
  const m = Math.round(min);
  if (m < 60) return t("{m} мин", { m });
  return t("{h} ч {m} мин", { h: Math.floor(m / 60), m: String(m % 60).padStart(2, "0") });
}

/** Среднее время до слияния за период, взвешенное числом влитых; нет влитых — null. */
export function avgMinutes(days: HomeDayPoint[]): number | null {
  const merged = days.reduce((s, d) => s + d.merged, 0);
  if (merged === 0) return null;
  return days.reduce((s, d) => s + d.avg_minutes * d.merged, 0) / merged;
}

/** «2026-11-26» → «26.11». */
export const dayLabel = (date: string): string => `${date.slice(8, 10)}.${date.slice(5, 7)}`;
