import { paragraphs } from "../text/anchors.ts";

// Положение абзацев textarea для меток на полях (SPR-54-WEB-DOC_MARGIN). Textarea растёт по тексту без своей
// прокрутки, поэтому верх абзаца берём из зеркального блока: скрытый `div` с теми же шрифтом, шириной и отступами,
// в котором у начала каждого абзаца стоит пустой `span`; его `offsetTop` и есть верх абзаца внутри textarea.

/** Кусок зеркального блока: обычный текст или отметка начала абзаца. */
export type MirrorPart = { kind: "text"; text: string } | { kind: "para"; para: number };

/** Атрибут отметки начала абзаца в зеркальном блоке. */
export const MIRROR_PARA_ATTR = "data-mirror-para";

/** Текст → куски зеркального блока: перед каждым абзацем отметка с его номером. */
export function mirrorParts(text: string): MirrorPart[] {
  const out: MirrorPart[] = [];
  let pos = 0;
  paragraphs(text).forEach((p, i) => {
    if (p.start > pos) out.push({ kind: "text", text: text.slice(pos, p.start) });
    out.push({ kind: "para", para: i });
    pos = p.start;
  });
  if (pos < text.length) out.push({ kind: "text", text: text.slice(pos) });
  return out;
}

/** Верх каждого абзаца (по номеру) — `offsetTop` отметок в зеркальном блоке. */
export function measureParaTops(mirror: HTMLElement): number[] {
  const tops: number[] = [];
  for (const el of mirror.querySelectorAll<HTMLElement>(`[${MIRROR_PARA_ATTR}]`)) {
    const para = Number(el.getAttribute(MIRROR_PARA_ATTR));
    if (Number.isInteger(para) && para >= 0) tops[para] = el.offsetTop;
  }
  return tops;
}

/**
 * Итоговый верх меток: каждая хочет встать на `wanted[i]`, но не выше низа предыдущей плюс `gap`
 * (метки одного абзаца — столбиком, наезжающие сдвигаются вниз). Порядок — как во входе.
 */
export function stackLabels(wanted: readonly number[], heights: readonly number[], gap = 4): number[] {
  const out: number[] = [];
  let bottom = -Infinity;
  for (let i = 0; i < wanted.length; i++) {
    const top = Math.max(wanted[i] ?? 0, bottom + gap);
    out.push(top);
    bottom = top + Math.max(heights[i] ?? 0, 0);
  }
  return out;
}

/** Свойства, от которых зависит перенос строк: их зеркальный блок берёт у textarea. */
const MIRROR_PROPS = [
  "boxSizing",
  "width",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderTopStyle",
  "borderRightStyle",
  "borderBottomStyle",
  "borderLeftStyle",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "fontStretch",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "textIndent",
  "tabSize",
] as const;

/** Перенести на зеркальный блок шрифт, ширину и отступы textarea. */
export function copyMirrorStyle(source: HTMLElement, mirror: HTMLElement): void {
  const cs = getComputedStyle(source);
  for (const p of MIRROR_PROPS) mirror.style[p] = cs[p];
  // ширина из стиля может быть `auto` (jsdom) — берём фактическую
  if (!cs.width || cs.width === "auto") mirror.style.width = `${source.offsetWidth}px`;
}
