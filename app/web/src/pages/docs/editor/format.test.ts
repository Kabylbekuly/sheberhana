import { afterEach, describe, expect, it, vi } from "vitest";
import { applyFormat, applyFormatTo, replaceRange, type FormatKind } from "./format.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

const lineKinds: [FormatKind, string][] = [["h1", "# "], ["h2", "## "], ["bullet", "- "], ["numbered", "1. "], ["checklist", "- [ ] "]];
describe("line formatting", () => {
  it.each(lineKinds)("%s toggles one line, multiple lines and empty selection", (kind, prefix) => {
    for (const original of ["word", "one\ntwo\nthree", ""]) {
      const result = applyFormat(original, 0, original.length, kind);
      expect(result.text).toBe(original.split("\n").map((line, i) => (kind === "numbered" ? `${i + 1}. ` : prefix) + line).join("\n"));
      expect(result.selStart).toBe(prefix.length);
      expect(result.selEnd).toBe(result.text.length);
      expect(applyFormat(result.text, result.selStart, result.selEnd, kind)).toEqual({ text: original, selStart: 0, selEnd: original.length });
    }
    expect(applyFormat("word", 2, 2, kind)).toEqual({ text: prefix + "word", selStart: prefix.length + 2, selEnd: prefix.length + 2 });
  });
  it("replaces headings and list styles, preserving indentation", () => {
    expect(applyFormat("# title", 2, 7, "h2")).toEqual({ text: "## title", selStart: 3, selEnd: 8 });
    expect(applyFormat("  - one\n  - two", 0, 15, "numbered").text).toBe("  1. one\n  2. two");
    expect(applyFormat("- [x] done\n- [ ] todo", 0, 21, "checklist").text).toBe("done\ntodo");
  });
  it("does not include a line starting at the exclusive selection end", () => {
    expect(applyFormat("one\ntwo", 0, 4, "h1")).toEqual({ text: "# one\ntwo", selStart: 2, selEnd: 6 });
    expect(applyFormat("\nnext", 0, 0, "h1")).toEqual({ text: "# \nnext", selStart: 2, selEnd: 2 });
    expect(applyFormat("one\n", 4, 4, "h1").text).toBe("one\n# ");
  });
});

describe("wrappers", () => {
  it.each<[FormatKind, string]>([["bold", "**"], ["italic", "*"], ["code", "`"]])("%s adds and removes wrappers with either selection", (kind, marker) => {
    for (const original of ["word", "one\ntwo", ""]) {
      const open = kind === "code" && original.includes("\n") ? "```\n" : marker;
      const close = open === "```\n" ? "\n```" : marker;
      const result = applyFormat(original, 0, original.length, kind);
      expect(result).toEqual({ text: open + original + close, selStart: open.length, selEnd: open.length + original.length });
      expect(applyFormat(result.text, result.selStart, result.selEnd, kind)).toEqual({ text: original, selStart: 0, selEnd: original.length });
      expect(applyFormat(result.text, 0, result.text.length, kind)).toEqual({ text: original, selStart: 0, selEnd: original.length });
    }
  });
  it("preserves surrounding text and UTF-16 selection coordinates", () => {
    expect(applyFormat("a 😀 z", 2, 4, "bold")).toEqual({ text: "a **😀** z", selStart: 4, selEnd: 6 });
  });
  it.each(["word", "one\ntwo", ""])("links %j and selects its destination or empty label", (label) => {
    const result = applyFormat(label, 0, label.length, "link");
    expect(result.text).toBe(`[${label}](url)`);
    expect(result.text.slice(result.selStart, result.selEnd)).toBe(label ? "url" : "");
    expect(result.selStart).toBe(label ? label.length + 3 : 1);
  });
});

function textarea(value = "abc def") {
  const ta = document.createElement("textarea");
  ta.value = value;
  document.body.append(ta);
  return ta;
}

describe("textarea insertion", () => {
  it.each(["missing", "false", "throws"])("falls back when execCommand %s", (mode) => {
    const ta = textarea();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => { frames.push(cb); return 1; });
    vi.stubGlobal("document", document);
    const command = vi.fn(() => { if (mode === "throws") throw new Error("unsupported"); return false; });
    Object.defineProperty(document, "execCommand", { configurable: true, value: mode === "missing" ? undefined : command });
    const fallback = vi.fn();
    replaceRange(ta, 1, 3, "XYZ", fallback);
    expect(fallback).toHaveBeenCalledExactlyOnceWith("aXYZ def");
    ta.value = fallback.mock.calls[0]![0];
    frames.forEach(cb => cb(0));
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([4, 4]);
    delete (document as Partial<Document>).execCommand;
  });
  it("uses one minimal native edit and restores formatting selection", () => {
    const ta = textarea();
    ta.setSelectionRange(4, 7);
    const command = vi.fn((_name: string, _ui: boolean, insert: string) => {
      expect(document.activeElement).toBe(ta);
      expect([ta.selectionStart, ta.selectionEnd]).toEqual([4, 7]);
      ta.setRangeText(insert);
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: command });
    const fallback = vi.fn();
    applyFormatTo(ta, "bold", fallback);
    expect(command).toHaveBeenCalledExactlyOnceWith("insertText", false, "**def**");
    expect(fallback).not.toHaveBeenCalled();
    expect(ta.value).toBe("abc **def**");
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([6, 9]);
    delete (document as Partial<Document>).execCommand;
  });
  it("restores the final selection after a deferred controlled textarea update", () => {
    const ta = textarea("word");
    ta.select();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => { frames.push(cb); return 1; });
    const setText = vi.fn();
    applyFormatTo(ta, "link", setText);
    ta.value = setText.mock.calls[0]![0];
    frames.forEach(cb => cb(0));
    expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe("url");
  });
  it("restores selection when the controlled value commits after the first frame", () => {
    const ta = textarea("word");
    ta.select();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => { frames.push(cb); return 1; });
    const setText = vi.fn();
    applyFormatTo(ta, "link", setText);
    // Под нагрузкой React коммитит controlled textarea позже первого кадра: кадр видит старый текст.
    frames.splice(0).forEach(cb => cb(0));
    // Коммит сбрасывает выделение в конец текста (как браузер при установке value).
    ta.value = setText.mock.calls[0]![0];
    frames.splice(0).forEach(cb => cb(0));
    expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe("url");
  });
});
