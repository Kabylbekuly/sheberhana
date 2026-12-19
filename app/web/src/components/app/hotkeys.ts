import { useEffect, useRef, useSyncExternalStore } from "react";

/** Cmd на macOS/iOS, Ctrl на остальных. */
export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

interface Combo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

function parse(combo: string): Combo {
  const parts = combo.toLowerCase().split("+").map((p) => p.trim());
  const key = parts.pop() ?? "";
  return { key: key === "esc" ? "escape" : key, mod: parts.includes("mod"), shift: parts.includes("shift"), alt: parts.includes("alt") };
}

function matches(e: KeyboardEvent, c: Combo): boolean {
  if (e.key.toLowerCase() !== c.key) return false;
  const mac = isMac();
  const mod = mac ? e.metaKey : e.ctrlKey;
  const other = mac ? e.ctrlKey : e.metaKey;
  return mod === c.mod && !other && e.altKey === c.alt && e.shiftKey === c.shift;
}

/** Фокус в поле ввода — горячие клавиши не мешают печатать. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") !== null;
}

function modalOpen(): boolean {
  return document.querySelector("[role=dialog], [role=alertdialog]") !== null;
}

export interface HotkeyOptions {
  enabled?: boolean;
  /** Что делает клавиша — строка в окне быстрых клавиш (`?`). Без неё клавиша там не показана. */
  label?: string;
  /** Клавиша работает на любой странице, а не только на этой. */
  global?: boolean;
}

/** Строка окна быстрых клавиш. */
export interface HotkeyHint {
  combo: string;
  label: string;
  global: boolean;
}

const hints = new Map<number, HotkeyHint>();
const listeners = new Set<() => void>();
let snapshot: readonly HotkeyHint[] = [];
let nextHint = 0;

function publish() {
  snapshot = [...hints.values()];
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Быстрые клавиши с подписью, которые сейчас действуют (их компоненты на экране). */
export function useHotkeyHints(): readonly HotkeyHint[] {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/**
 * Показать клавишу в окне быстрых клавиш, не обрабатывая её здесь: для клавиш, которые ловит
 * другой код (Cmd/Ctrl+B — `SidebarProvider`).
 */
export function useHotkeyHint(combo: string, label: string | undefined, { enabled = true, global = false }: HotkeyOptions = {}) {
  useEffect(() => {
    if (!enabled || !label) return;
    const id = nextHint++;
    hints.set(id, { combo, label, global });
    publish();
    return () => {
      hints.delete(id);
      publish();
    };
  }, [combo, label, enabled, global]);
}

const KEY_NAMES: Record<string, string> = { enter: "Enter", escape: "Esc" };

/** Клавиши сочетания для показа: `mod+enter` → `["⌘", "Enter"]` на macOS, `["Ctrl", "Enter"]` иначе; `shift+?` → `["?"]`. */
export function comboKeys(combo: string): string[] {
  const c = parse(combo);
  const keys: string[] = [];
  if (c.mod) keys.push(isMac() ? "⌘" : "Ctrl");
  if (c.alt) keys.push(isMac() ? "⌥" : "Alt");
  // знак, который сам набирается с Shift (`?`), показывается без него
  if (c.shift && /^[a-z0-9]/.test(c.key)) keys.push("Shift");
  keys.push(KEY_NAMES[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key));
  return keys;
}

/**
 * Быстрая клавиша: `"c"`, `"mod+k"` (mod — Cmd на macOS, Ctrl иначе), `"escape"`, `"shift+?"`.
 * Не срабатывает при фокусе в поле ввода и при открытом модальном окне — кроме `mod+…`
 * (`mod+k` открывает палитру откуда угодно). С `label` клавиша видна в окне быстрых клавиш.
 */
export function useHotkey(combo: string, handler: (e: KeyboardEvent) => void, options: HotkeyOptions = {}) {
  const { enabled = true } = options;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useHotkeyHint(combo, options.label, options);

  useEffect(() => {
    if (!enabled) return;
    const c = parse(combo);
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if (!matches(e, c)) return;
      if (!c.mod && (typing(e.target) || modalOpen())) return;
      e.preventDefault();
      handlerRef.current(e);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [combo, enabled]);
}
