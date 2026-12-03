import type { TaskStatus } from "@sheberhana/shared";

/** Цвета областей — как `AREA_HUES` в `kit/board.py`. */
export const AREA_HUES: Record<string, number> = {
  BACKEND: 262,
  API: 262,
  WEB: 205,
  MOBILE: 150,
  SDK: 32,
  DEPLOY: 340,
  OPS: 340,
  QA: 48,
  DOCS: 190,
};

/** Оттенок области; неизвестная — сумма кодов символов по модулю 360, как в `board.py`. */
export function areaHue(area: string): number {
  const known = AREA_HUES[area];
  if (known !== undefined) return known;
  let sum = 0;
  for (const ch of area) sum += ch.codePointAt(0) ?? 0;
  return sum % 360;
}

export const STATUS_LABEL: Record<TaskStatus, string> = {
  draft: "Черновики",
  new: "Новые",
  work: "В работе",
  review: "На проверке",
  hold: "На паузе",
  done: "Готово",
  old: "Архив",
};

/** `0.274` → `$0.27`. */
export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** Процент недельного лимита: `0.42` → `0,4%`, `3.46` → `3,5%`, `12.3` → `12%`; ноль — `0%`, крохи — `<0,1%`. */
export function pct(p: number): string {
  if (!(p > 0)) return "0%";
  if (p < 0.05) return "<0,1%";
  if (p < 10) return `${p.toFixed(1).replace(".", ",")}%`;
  return `${Math.round(p)}%`;
}

/**
 * `x.toFixed(d)` для d = 0 или 1, но точная середина округляется к чётному, как формат `:.Nf` в Python
 * (`toFixed` берёт большее). Точная середина в двоичном виде бывает только у кратных 1/2 (d=0) и 1/4 (d=1).
 */
function pyFixed(x: number, d: 0 | 1): string {
  const quarters = d === 0 ? x * 2 : x * 4; // умножение на степень двойки точное
  const tie = Number.isInteger(quarters) && Math.abs(quarters % 2) === 1;
  if (!tie) return x.toFixed(d);
  const scaled = Math.floor(x * 10 ** d); // для середины произведение точное
  const even = scaled % 2 === 0 ? scaled : scaled + 1;
  return (even / 10 ** d).toFixed(d);
}

/** Токены как `tok` в `board.py`: `1.2 млн`, `35 тыс.`, `812`. */
export function tokens(n: number): string {
  n = Math.trunc(n || 0);
  if (n >= 1e6) return `${pyFixed(n / 1e6, 1)} млн`;
  if (n >= 1000) return `${pyFixed(n / 1e3, 0)} тыс.`;
  return String(n);
}

/** Разобрать `YYYY-MM-DD HH:MM[:SS]` как местное время. */
export function parseTime(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return new Date(NaN);
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0);
}

/** «назад» как `ago` в `board.py`. */
export function ago(time: string, now: Date = new Date()): string {
  const t = parseTime(time).getTime();
  if (Number.isNaN(t)) return time;
  const s = Math.max(0, Math.floor((now.getTime() - t) / 1000));
  if (s < 90) return "только что";
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  if (s < 86400) return `${Math.floor(s / 3600)} ч назад`;
  return `${Math.floor(s / 86400)} дн назад`;
}

/** Длительность: `45 с`, `3 мин 05 с`, `1 ч 02 мин`. */
export function duration(sec: number): string {
  sec = Math.max(0, Math.round(sec || 0));
  if (sec < 60) return `${sec} с`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} мин ${String(sec % 60).padStart(2, "0")} с`;
  return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, "0")} мин`;
}
