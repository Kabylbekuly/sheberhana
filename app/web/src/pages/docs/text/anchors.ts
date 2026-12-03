import { type DocLink, DocAnchorKeySchema, docAnchor, parseDocAnchors, parsePendingAnchorKey } from "@sheberhana/shared";
import { alignParas } from "./align.ts";

// Модель текста рабочего документа (SPR-54-EPIC-WORK_DOC): в textarea видно текст без якорей `<!--sheber:KEY-->`,
// а якоря хранятся рядом — номером абзаца. Чистые функции: без DOM и сети.

/** Якорь, привязанный к абзацу видимого текста. */
export interface ParaAnchor {
  key: string;
  /** Номер абзаца в видимом тексте, с нуля. */
  para: number;
}

/** Абзац в видимом тексте: от начала первой строки до конца последней (без `\n`). */
export interface ParaSpan {
  start: number;
  end: number;
}

const BLANK_LINE = /^\s*$/;

/** Абзацы текста: блоки непустых строк между пустыми (или пробельными) строками. */
export function paragraphs(text: string): ParaSpan[] {
  const out: ParaSpan[] = [];
  let cur: ParaSpan | null = null;
  let pos = 0;
  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl === -1) nl = text.length;
    if (BLANK_LINE.test(text.slice(pos, nl))) {
      if (cur) out.push(cur);
      cur = null;
    } else if (cur) {
      cur.end = nl;
    } else {
      cur = { start: pos, end: nl };
    }
    pos = nl + 1;
  }
  if (cur) out.push(cur);
  return out;
}

/** Номер абзаца, в котором или под которым стоит позиция; выше первого абзаца — null. */
function paraIndexAt(paras: readonly ParaSpan[], offset: number): number | null {
  let found: number | null = null;
  for (let i = 0; i < paras.length; i++) {
    if (paras[i].start > offset) break;
    found = i;
  }
  return found;
}

/** Абзац под курсором; курсор в пустых строках между абзацами — ближайший абзац сверху, выше первого — null. */
export function paragraphAt(text: string, cursor: number): number | null {
  return paraIndexAt(paragraphs(text), cursor);
}

/** Тексты абзацев по порядку. */
export function paragraphTexts(text: string): string[] {
  return paragraphs(text).map((p) => text.slice(p.start, p.end));
}

/** Задетые выделением абзацы и их текст (от начала первого до конца последнего). */
export function selectionParas(text: string, start: number, end: number): { paras: number[]; excerpt: string } {
  const ps = paragraphs(text);
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const paras: number[] = [];
  if (from < to) {
    for (let i = 0; i < ps.length; i++) {
      if (ps[i].start < to && ps[i].end > from) paras.push(i);
    }
  }
  if (paras.length === 0) {
    const at = paraIndexAt(ps, from);
    if (at !== null) paras.push(at);
  }
  if (paras.length === 0) return { paras, excerpt: "" };
  return { paras, excerpt: text.slice(ps[paras[0]].start, ps[paras[paras.length - 1]].end) };
}

function sortAnchors(anchors: ParaAnchor[]): ParaAnchor[] {
  // sort устойчив: внутри абзаца якоря держат порядок
  return anchors.sort((a, b) => a.para - b.para);
}

/** Тело документа → видимый текст и якоря по абзацам. Пробелы прямо перед якорем уходят вместе с ним. */
export function splitDoc(body: string): { text: string; anchors: ParaAnchor[] } {
  let text = "";
  let pos = 0;
  const at: { key: string; offset: number }[] = [];
  for (const a of parseDocAnchors(body)) {
    let cut = a.start;
    while (cut > pos && (body[cut - 1] === " " || body[cut - 1] === "\t")) cut--;
    text += body.slice(pos, cut);
    at.push({ key: a.key, offset: text.length });
    pos = a.end;
  }
  text += body.slice(pos);
  const ps = paragraphs(text);
  // якорь выше первого абзаца (или в тексте без абзацев) относим к абзацу 0
  const anchors = at.map(({ key, offset }) => ({ key, para: paraIndexAt(ps, offset) ?? 0 }));
  return { text, anchors };
}

/**
 * Видимый текст и якоря → тело документа: якоря абзаца встают в конец его последней строки через пробел
 * (`текст <!--sheber:KEY-->`). Номер за пределами текста прижимается к последнему абзацу; в тексте без абзацев
 * якоря дописываются в конец. Некорректные ключи пропускаются.
 */
export function joinDoc(text: string, anchors: readonly ParaAnchor[]): string {
  const valid = anchors.filter((a) => DocAnchorKeySchema.safeParse(a.key).success);
  if (valid.length === 0) return text;
  const ps = paragraphs(text);
  if (ps.length === 0) return text + valid.map((a) => docAnchor(a.key)).join("");
  const byPara = new Map<number, string[]>();
  for (const a of valid) {
    const para = Math.min(Math.max(Math.trunc(a.para) || 0, 0), ps.length - 1);
    const list = byPara.get(para);
    if (list) list.push(a.key);
    else byPara.set(para, [a.key]);
  }
  let out = "";
  let pos = 0;
  for (let i = 0; i < ps.length; i++) {
    const keys = byPara.get(i);
    if (!keys) continue;
    let end = ps[i].end;
    // перед пробелами в конце строки: split убирает пробелы перед якорем, и текст вернётся тем же
    while (end > ps[i].start && /[ \t\r]/.test(text[end - 1])) end--;
    out += text.slice(pos, end) + keys.map((k) => " " + docAnchor(k)).join("");
    pos = end;
  }
  return out + text.slice(pos);
}

/**
 * Якоря после правки текста. Общие абзацы в начале и в конце (и вообще равные абзацы по порядку) держат якоря
 * со сдвигом номеров; изменённые между ними — по порядку, если их столько же, иначе по похожести
 * (больше половины общих слов). Абзац, перенесённый целиком в другое место, увозит якоря с собой.
 * Удалённый абзац теряет якоря.
 */
export function carryAnchors(prevText: string, nextText: string, anchors: readonly ParaAnchor[]): ParaAnchor[] {
  if (anchors.length === 0) return [];
  const prev = paragraphTexts(prevText);
  const next = paragraphTexts(nextText);
  const map = alignParas(prev, next);
  // перенос целиком: удалённый якорный абзац, равный новому несопоставленному абзацу
  const used = new Set<number>();
  for (const s of map) if (s !== null) used.add(s);
  const anchored = new Set(anchors.map((a) => a.para));
  for (let b = 0; b < prev.length; b++) {
    if (map[b] !== null || !anchored.has(b)) continue;
    const s = next.findIndex((t, i) => !used.has(i) && t === prev[b]);
    if (s >= 0) {
      map[b] = s;
      used.add(s);
    }
  }
  const out: ParaAnchor[] = [];
  const seen = new Set<string>();
  for (const a of anchors) {
    if (!Number.isInteger(a.para) || a.para < 0 || a.para >= map.length) continue;
    const para = map[a.para];
    if (para === null) continue;
    const id = `${para}\n${a.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ key: a.key, para });
  }
  return sortAnchors(out);
}

/** Якорь к абзацу; ключ, уже стоящий у другого абзаца, переезжает (дублей ключа не бывает). */
export function addAnchor(anchors: readonly ParaAnchor[], key: string, para: number): ParaAnchor[] {
  if (anchors.some((a) => a.key === key && a.para === para) && anchors.filter((a) => a.key === key).length === 1) {
    return [...anchors];
  }
  return sortAnchors([...anchors.filter((a) => a.key !== key), { key, para }]);
}

/**
 * Ключи `link-<id>` → ID задачи, когда у связи появился `task_id`. Без замен возвращает тот же массив.
 * Если ID задачи уже стоит у того же абзаца, второй якорь не добавляется.
 */
export function resolvePending(
  anchors: readonly ParaAnchor[],
  links: readonly Pick<DocLink, "id" | "task_id">[],
): readonly ParaAnchor[] {
  const taskByLink = new Map<number, string>();
  for (const l of links) {
    if (l.task_id !== null && DocAnchorKeySchema.safeParse(l.task_id).success) taskByLink.set(l.id, l.task_id);
  }
  let changed = false;
  const out: ParaAnchor[] = [];
  const seen = new Set<string>();
  for (const a of anchors) {
    const linkId = parsePendingAnchorKey(a.key);
    const task = linkId === null ? undefined : taskByLink.get(linkId);
    const key = task ?? a.key;
    if (task !== undefined) changed = true;
    const id = `${a.para}\n${key}`;
    if (seen.has(id)) {
      changed = true;
      continue;
    }
    seen.add(id);
    out.push(key === a.key ? a : { key, para: a.para });
  }
  return changed ? out : anchors;
}
