export type FormatKind = "h1" | "h2" | "bold" | "italic" | "bullet" | "numbered" | "checklist" | "code" | "link";

export interface FormatEdit { text: string; selStart: number; selEnd: number }

const linePrefix = /^(\s*?)(#{1,6} |[-+*] \[[ xX]\] |[-+*] |\d+[.)] )/;

/** Selection offsets use textarea's UTF-16 coordinates; the end is exclusive. */
export function applyFormat(text: string, selStart: number, selEnd: number, kind: FormatKind): FormatEdit {
  const start = Math.max(0, Math.min(selStart, selEnd, text.length));
  const end = Math.max(start, Math.min(Math.max(selStart, selEnd), text.length));
  const edit = (from: number, to: number, insert: string, a: number, b: number): FormatEdit => ({
    text: text.slice(0, from) + insert + text.slice(to), selStart: a, selEnd: b,
  });
  if (kind === "h1" || kind === "h2" || kind === "bullet" || kind === "numbered" || kind === "checklist") {
    const from = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
    const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
    const newline = text.indexOf("\n", last);
    const to = newline < 0 ? text.length : newline;
    const lines = text.slice(from, to).split("\n");
    const prefix = (i: number) => kind === "h1" ? "# " : kind === "h2" ? "## " :
      kind === "bullet" ? "- " : kind === "checklist" ? "- [ ] " : `${i + 1}. `;
    const matches = lines.map(line => line.match(linePrefix));
    const remove = matches.every(m => m && (kind === "numbered" ? /^\d+[.)] $/.test(m[2]!) :
      kind === "checklist" ? /^[-+*] \[[ xX]\] $/.test(m[2]!) :
      kind === "bullet" ? /^[-+*] $/.test(m[2]!) : m[2] === prefix(0)));
    let oldOffset = from;
    let delta = 0;
    let a = start, b = end;
    const changed = lines.map((line, i) => {
      const indent = matches[i]?.[1] ?? line.match(/^\s*/)?.[0] ?? "";
      const oldLength = matches[i]?.[2]?.length ?? 0;
      const nextPrefix = remove ? "" : prefix(i);
      const boundary = oldOffset + indent.length;
      const map = (pos: number) => pos < boundary ? pos + delta :
        pos + delta + nextPrefix.length - Math.min(oldLength, pos - boundary);
      if (start >= oldOffset && start <= oldOffset + line.length) a = map(start);
      if (end >= oldOffset && end <= oldOffset + line.length) b = map(end);
      oldOffset += line.length + 1;
      delta += nextPrefix.length - oldLength;
      return indent + nextPrefix + line.slice(indent.length + oldLength);
    }).join("\n");
    if (end > to) b = end + delta;
    return edit(from, to, changed, a, b);
  }
  const selected = text.slice(start, end);
  if (kind === "link") {
    const insert = `[${selected}](url)`;
    return edit(start, end, insert, start + (selected ? selected.length + 3 : 1),
      start + (selected ? selected.length + 6 : 1));
  }
  const marker = kind === "bold" ? "**" : kind === "italic" ? "*" : "`";
  const open = kind === "code" && selected.includes("\n") ? "```\n" : marker;
  const close = open === "```\n" ? "\n```" : marker;
  if (start >= open.length && text.slice(start - open.length, start) === open && text.slice(end, end + close.length) === close) {
    return edit(start - open.length, end + close.length, selected, start - open.length, end - open.length);
  }
  if (selected.length >= open.length + close.length && selected.startsWith(open) && selected.endsWith(close)) {
    const inner = selected.slice(open.length, -close.length);
    return edit(start, end, inner, start, start + inner.length);
  }
  return edit(start, end, open + selected + close, start + open.length, end + open.length);
}

function afterRender(ta: HTMLTextAreaElement, start: number, end: number, expected: string) {
  // Retry until React commits the controlled value: a late commit (under load) resets the selection to the end.
  const view = ta.ownerDocument.defaultView;
  if (!view) return;
  let tries = 0;
  const tick = () => {
    if (ta.ownerDocument.activeElement !== ta) return;
    if (ta.value === expected) {
      ta.setSelectionRange(start, end);
      return;
    }
    if (++tries < 60) view.requestAnimationFrame(tick);
  };
  view.requestAnimationFrame(tick);
}

/** Native insertText preserves the browser undo history and emits React's input event. */
export function replaceRange(ta: HTMLTextAreaElement, from: number, to: number, insert: string, fallback: (next: string) => void): void {
  const next = ta.value.slice(0, from) + insert + ta.value.slice(to);
  ta.focus();
  ta.setSelectionRange(from, to);
  try {
    if (ta.ownerDocument.execCommand?.("insertText", false, insert)) return;
  } catch { /* Unsupported commands use the controlled-input path below. */ }
  fallback(next);
  const caret = from + insert.length;
  ta.setSelectionRange(caret, caret);
  afterRender(ta, caret, caret, next);
}

export function applyFormatTo(ta: HTMLTextAreaElement, kind: FormatKind, setText: (next: string) => void): void {
  const before = ta.value;
  const result = applyFormat(before, ta.selectionStart, ta.selectionEnd, kind);
  let from = 0;
  while (from < before.length && from < result.text.length && before[from] === result.text[from]) from++;
  let to = before.length, nextTo = result.text.length;
  while (to > from && nextTo > from && before[to - 1] === result.text[nextTo - 1]) { to--; nextTo--; }
  replaceRange(ta, from, to, result.text.slice(from, nextTo), setText);
  ta.setSelectionRange(result.selStart, result.selEnd);
  afterRender(ta, result.selStart, result.selEnd, result.text);
}
