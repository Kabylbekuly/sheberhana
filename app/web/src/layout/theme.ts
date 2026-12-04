import { useCallback, useSyncExternalStore } from "react";
import { t } from "../i18n/index.ts";

export type ThemeChoice = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_KEY = "sheberhana.theme";

export const THEME_LABEL: Record<ThemeChoice, string> = {
  system: t("как в системе"),
  light: t("светлая"),
  dark: t("тёмная"),
};

/** Порядок пунктов в меню темы и в палитре. */
export const THEME_ORDER: ThemeChoice[] = ["dark", "light", "system"];

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Сохранённый выбор; без него — тёмная. */
export function loadTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" || v === "system" ? v : "dark";
  } catch {
    return "dark";
  }
}

function systemDark(): boolean {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia(DARK_QUERY).matches;
  } catch {
    return false;
  }
}

export function resolveTheme(choice: ThemeChoice): ResolvedTheme {
  if (choice === "system") return systemDark() ? "dark" : "light";
  return choice;
}

// Текущее состояние темы и подписчики (`useTheme`).
let current: ThemeChoice | null = null;
let resolved: ResolvedTheme = "dark";
let snapshot: { choice: ThemeChoice; resolved: ResolvedTheme } | null = null;
const listeners = new Set<() => void>();
let systemQuery: MediaQueryList | null = null;

function onSystemChange() {
  if (current === "system") applyTheme("system");
}

function watchSystem(on: boolean) {
  if (on && !systemQuery && typeof window.matchMedia === "function") {
    systemQuery = window.matchMedia(DARK_QUERY);
    systemQuery.addEventListener?.("change", onSystemChange);
  } else if (!on && systemQuery) {
    systemQuery.removeEventListener?.("change", onSystemChange);
    systemQuery = null;
  }
}

/**
 * Поставить тему на `<html data-theme>`: всегда `light` или `dark`.
 * «Как в системе» — по `prefers-color-scheme`, и следим за его сменой.
 */
export function applyTheme(choice: ThemeChoice): void {
  current = choice;
  resolved = resolveTheme(choice);
  document.documentElement.dataset.theme = resolved;
  watchSystem(choice === "system");
  snapshot = null;
  for (const l of listeners) l();
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // хранилище недоступно — выбор живёт до перезагрузки
  }
  applyTheme(choice);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

function getSnapshot() {
  if (current === null) {
    current = loadTheme();
    resolved = resolveTheme(current);
  }
  if (!snapshot) snapshot = { choice: current, resolved };
  return snapshot;
}

/** Тема сайта: выбор, итоговая (`light|dark`) и смена выбора (сохраняет и применяет). */
export function useTheme(): { choice: ThemeChoice; resolved: ResolvedTheme; setChoice: (c: ThemeChoice) => void } {
  const s = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setChoice = useCallback((c: ThemeChoice) => saveTheme(c), []);
  return { choice: s.choice, resolved: s.resolved, setChoice };
}
