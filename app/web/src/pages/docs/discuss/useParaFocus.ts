import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router";

import type { DocEditorHandle } from "../editor/useDocEditor.ts";
import { copyMirrorStyle } from "../margin/measure.ts";
import { paragraphs } from "../text/anchors.ts";

/** `?para=<n>` → номер абзаца: только целое ≥ 0 в пределах `count` абзацев, иначе null. */
export function parseParaParam(raw: string | null, count: number): number | null {
  if (raw === null || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n < count ? n : null;
}

/**
 * Прокрутить страницу к позиции `offset` в textarea без своей прокрутки (она растёт по тексту): зеркальный блок
 * с теми же шрифтом и шириной поверх поля, отметка на месте позиции и её scrollIntoView. Нет API — ничего.
 */
function scrollToOffset(ta: HTMLTextAreaElement, offset: number): void {
  const parent = ta.parentElement;
  if (!parent) return;
  const mirror = document.createElement("div");
  try {
    copyMirrorStyle(ta, mirror);
  } catch {
    // нет getComputedStyle — прокрутка на глаз не нужна, курсор уже стоит
  }
  Object.assign(mirror.style, {
    position: "absolute",
    top: `${ta.offsetTop}px`,
    left: `${ta.offsetLeft}px`,
    visibility: "hidden",
    pointerEvents: "none",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
  });
  mirror.setAttribute("aria-hidden", "true");
  mirror.textContent = ta.value.slice(0, offset);
  const mark = document.createElement("span");
  mark.textContent = String.fromCharCode(0x200b); // пробел нулевой ширины: у отметки есть строка
  mirror.appendChild(mark);
  parent.appendChild(mirror);
  try {
    if (typeof mark.scrollIntoView === "function") mark.scrollIntoView({ block: "center" });
  } finally {
    mirror.remove();
  }
}

/**
 * Ссылка из чата `/p/<pid>/docs/<id>?para=<n>` (SPR-61-WEB-DOC_DISCUSS_CHAT): после загрузки текста один раз
 * ставит курсор в начало абзаца `n`, фокус в поле и прокрутку к нему. Неверный номер — ничего не делает.
 * Один раз на пару «документ + номер»: дальше владелец пишет, и курсор никто не двигает.
 */
export function useParaFocus(editor: Pick<DocEditorHandle, "doc" | "text" | "textareaRef">): void {
  const [params] = useSearchParams();
  const raw = params.get("para");
  const doneRef = useRef<string | null>(null);
  const { doc, text, textareaRef } = editor;

  useEffect(() => {
    if (!doc || raw === null) return;
    const key = `${doc.project_id}:${doc.id}:${raw}`;
    if (doneRef.current === key) return;
    const ta = textareaRef.current;
    // Поле ещё не показало текст этого документа — подождём следующего кадра с текстом.
    if (!ta || ta.value !== text) return;
    doneRef.current = key;
    const spans = paragraphs(text);
    const n = parseParaParam(raw, spans.length);
    if (n === null) return;
    const pos = spans[n]!.start;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    try {
      scrollToOffset(ta, pos);
    } catch {
      // прокрутка — удобство: курсор и фокус уже на месте
    }
  }, [doc, text, raw, textareaRef]);
}
