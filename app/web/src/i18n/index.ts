import type { ReactNode } from "react";

/**
 * Язык интерфейса.
 *
 * Исходный текст сайта — русский, и сама русская строка служит ключом словаря: `t("Доска")` по-русски
 * возвращает её же, по-английски — перевод из `en/` или ту же русскую строку, если перевода ещё нет.
 * Поэтому непереведённое место не ломается, а переводить можно по одному экрану.
 *
 * Язык выбирается один раз, до первого рендера: `?lang=` в адресе, сохранённый выбор, языки браузера
 * (читающим по-русски — русский). Смена языка перезагружает страницу, поэтому `t()` — обычная функция,
 * её можно звать и в константах модулей. Английский словарь грузится отдельным файлом и только по-английски.
 */

export type Lang = "ru" | "en";
export type Dict = Readonly<Record<string, string>>;
type Vars = Readonly<Record<string, string | number>>;

export const LANG_KEY = "sheberhana.lang";

/** Языки в меню — каждый своим названием. */
export const LANGUAGES: readonly { id: Lang; name: string }[] = [
  { id: "ru", name: "Русский" },
  { id: "en", name: "English" },
];

/** Языки, читающим на которых привычнее русский интерфейс, чем английский. */
const READS_RUSSIAN = /^(ru|kk|uk|be|ky|uz|tg)\b/i;

function isLang(v: unknown): v is Lang {
  return v === "ru" || v === "en";
}

/** Выбор языка: `?lang=` → сохранённый → языки браузера; без сведений — русский. */
export function pickLanguage(from: { query?: string | null; saved?: string | null; browser?: readonly string[] }): Lang {
  if (isLang(from.query)) return from.query;
  if (isLang(from.saved)) return from.saved;
  const browser = from.browser ?? [];
  if (browser.length === 0) return "ru";
  return browser.some((l) => READS_RUSSIAN.test(l)) ? "ru" : "en";
}

function readSaved(): string | null {
  try {
    return localStorage.getItem(LANG_KEY);
  } catch {
    return null;
  }
}

function save(lang: Lang): void {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    // без хранилища выбор живёт до перезагрузки
  }
}

function detect(): Lang {
  if (typeof window === "undefined") return "ru";
  const query = new URLSearchParams(window.location.search).get("lang");
  const lang = pickLanguage({
    query,
    saved: readSaved(),
    browser: typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language],
  });
  // ссылка с ?lang= запоминает язык: дальше по сайту он тот же
  if (isLang(query)) save(query);
  return lang;
}

let current: Lang = detect();
let dict: Dict | null = current === "en" ? (await import("./en/index.ts")).EN : null;

if (typeof document !== "undefined") document.documentElement.lang = current;

/** Текущий язык. */
export function language(): Lang {
  return current;
}

/** Локаль для `Intl` и `toLocaleString`. */
export function locale(): string {
  return current === "en" ? "en-US" : "ru-RU";
}

/** Сменить язык: запомнить и перезагрузить страницу (константы модулей пересчитаются с новым языком). */
export function setLanguage(lang: Lang): void {
  save(lang);
  if (lang !== current) window.location.reload();
}

/** Только для тестов: язык и словарь без перезагрузки. Русский — без словаря. */
export async function setLanguageForTests(lang: Lang, customDict?: Dict): Promise<void> {
  current = lang;
  dict = lang === "en" ? (customDict ?? (await import("./en/index.ts")).EN) : null;
}

function fill(text: string, vars: Vars): string {
  return text.replace(/\{(\w+)\}/g, (m, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : m));
}

function lookup(text: string, context?: string): string {
  if (!dict) return text;
  const key = context ? `${text}|${context}` : text;
  return Object.hasOwn(dict, key) ? dict[key]! : text;
}

/**
 * Перевод строки. Подстановки — `{имя}`: `t("{n} мин назад", { n: 5 })`.
 * В ключ идёт вся фраза целиком, а не её куски: порядок слов в языках разный.
 *
 * Для омонимов (одно русское слово с разным смыслом) передаётся необязательный контекст:
 * `t("Вид", "topic")` или `t("Вид", vars, "topic")` ищет ключ `"Вид|topic"` в словаре,
 * а по-русски возвращает `"Вид"`. Если перевода с этим контекстом нет, возвращается русская строка.
 */
export function t(text: string, context: string): string;
export function t(text: string, vars?: Vars, context?: string): string;
export function t(text: string, varsOrContext?: Vars | string, context?: string): string {
  const vars = typeof varsOrContext === "string" ? undefined : varsOrContext;
  const ctx = typeof varsOrContext === "string" ? varsOrContext : context;
  const s = lookup(text, ctx);
  return vars ? fill(s, vars) : s;
}

/**
 * Перевод фразы, в которую вставлены элементы (ссылка, `<code>`, число жирным): `{имя}` заменяется узлом.
 * `tNodes("Откройте {link} и войдите", { link: <a href="…">ссылку</a> })` → массив для JSX.
 * Необязательный `context` ищет ключ `"фраза|context"` так же, как `t()`.
 */
export function tNodes(text: string, nodes: Readonly<Record<string, ReactNode>>, context?: string): ReactNode[] {
  const s = lookup(text, context);
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of s.matchAll(/\{(\w+)\}/g)) {
    const key = m[1]!;
    if (!Object.hasOwn(nodes, key)) continue;
    if (m.index > last) out.push(s.slice(last, m.index));
    out.push(nodes[key]);
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

function ruForm(n: number, one: string, few: string, many: string): string {
  const d = Math.abs(n) % 10;
  const dd = Math.abs(n) % 100;
  if (d === 1 && dd !== 11) return one;
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return few;
  return many;
}

/**
 * Форма слова для числа (само число не подставляется): `plural(5, "задача", "задачи", "задач")` → «задач».
 * В английском словаре ключ — три формы через `|`, значение — две: `"задача|задачи|задач": "task|tasks"`.
 */
export function plural(n: number, one: string, few: string, many: string): string {
  const key = `${one}|${few}|${many}`;
  const en = dict && Object.hasOwn(dict, key) ? dict[key] : undefined;
  if (en !== undefined) {
    const [singular, plural = singular] = en.split("|");
    return Math.abs(n) === 1 ? singular! : plural;
  }
  return ruForm(n, one, few, many);
}
