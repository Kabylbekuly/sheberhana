import { useEffect, useRef } from "react";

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
}

/**
 * Быстрая клавиша: `"c"`, `"mod+k"` (mod — Cmd на macOS, Ctrl иначе), `"escape"`, `"shift+?"`.
 * Не срабатывает при фокусе в поле ввода и при открытом модальном окне — кроме `mod+…`
 * (`mod+k` открывает палитру откуда угодно).
 */
export function useHotkey(combo: string, handler: (e: KeyboardEvent) => void, { enabled = true }: HotkeyOptions = {}) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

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
