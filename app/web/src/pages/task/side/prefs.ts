import { useCallback, useEffect, useState } from "react";

// Настройки правой панели задачи в браузере: ширина и «скрыта». Не в базе: это вид у конкретного окна (как у Orca),
// а не свойство задачи. Хранилище недоступно (приватный режим) — значения по умолчанию, страница работает.

const WIDTH_KEY = "sheberhana.task-side.width";
const HIDDEN_KEY = "sheberhana.task-side.hidden";

export const SIDE_MIN = 360;
export const SIDE_DEFAULT = 560;
/** Наибольшая ширина — доля окна: содержимое слева не должно исчезнуть совсем. */
export const SIDE_MAX_SHARE = 0.7;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // хранилище недоступно — настройка живёт до перезагрузки
  }
}

/** Ширина в пределах SIDE_MIN … доля окна. */
export function clampWidth(w: number, viewport = typeof window === "undefined" ? 1440 : window.innerWidth): number {
  const max = Math.max(SIDE_MIN, Math.floor(viewport * SIDE_MAX_SHARE));
  return Math.round(Math.min(max, Math.max(SIDE_MIN, w)));
}

export function loadWidth(): number {
  const n = Number(read(WIDTH_KEY));
  return Number.isFinite(n) && n > 0 ? clampWidth(n) : SIDE_DEFAULT;
}

/** Ширина панели: меняется сразу, в хранилище пишется по `commit` (конец перетаскивания). */
export function useSideWidth(): { width: number; setWidth: (w: number) => void; commit: (w?: number) => void } {
  const [width, setState] = useState(loadWidth);
  const setWidth = useCallback((w: number) => setState(clampWidth(w)), []);
  const commit = useCallback((w?: number) => {
    setState((cur) => {
      const v = clampWidth(w ?? cur);
      write(WIDTH_KEY, String(v));
      return v;
    });
  }, []);
  return { width, setWidth, commit };
}

export function useSideHidden(): [boolean, (hidden: boolean) => void] {
  const [hidden, setState] = useState(() => read(HIDDEN_KEY) === "1");
  const set = useCallback((h: boolean) => {
    setState(h);
    write(HIDDEN_KEY, h ? "1" : null);
  }, []);
  return [hidden, set];
}

/** Окно достаточно широкое, чтобы панель стояла справа; уже — она уходит под содержимое. */
export const WIDE_QUERY = "(min-width: 1024px)";

export function useWide(): boolean {
  const get = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(WIDE_QUERY).matches;
  const [wide, setWide] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(WIDE_QUERY);
    const on = () => setWide(mql.matches);
    on();
    mql.addEventListener?.("change", on);
    return () => mql.removeEventListener?.("change", on);
  }, []);
  return wide;
}
