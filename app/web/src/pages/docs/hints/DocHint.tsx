import { useId, useLayoutEffect, useRef, useState } from "react";
import { isMac } from "@/components/app";
import { Kbd } from "@/components/ui/kbd";
import { t, tNodes } from "@/i18n";
import type { DocEditorHandle } from "../editor/useDocEditor.ts";
import { copyMirrorStyle, measureParaTops, mirrorParts } from "../margin/measure.ts";
import { paragraphAt, paragraphs } from "../text/anchors.ts";

export function DocHint({ editor, panelOpen }: {
  editor: Pick<DocEditorHandle, "text" | "readOnly" | "textareaRef">;
  panelOpen: boolean;
}) {
  const { text, readOnly, textareaRef } = editor;
  const id = useId();
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  const empty = text.trim() === "";
  const shortcut = isMac() ? "⌘K" : "Ctrl+K";

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    const mirror = mirrorRef.current;
    if (!ta || !mirror || readOnly) return;
    const previous = ta.getAttribute("aria-describedby");
    ta.setAttribute("aria-describedby", [previous, id].filter(Boolean).join(" "));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      if (panelOpen) { setTop(null); return; }
      const origin = ta.getBoundingClientRect().top - mirror.parentElement!.getBoundingClientRect().top;
      if (empty) {
        const line = parseFloat(getComputedStyle(ta).lineHeight) || 24;
        setTop(origin + line + 12);
        return;
      }
      if (document.activeElement !== ta) { setTop(null); return; }
      const para = paragraphAt(text, ta.selectionStart) ?? paragraphs(text).findIndex(
        (p) => p.start < ta.selectionEnd && p.end > ta.selectionStart,
      );
      if (para < 0) { setTop(null); return; }
      copyMirrorStyle(ta, mirror);
      setTop(origin + (measureParaTops(mirror)[para] ?? 0));
    };
    const restart = () => {
      clearTimeout(timer);
      setTop(null);
      if (empty) measure();
      else timer = setTimeout(measure, 800);
    };
    const events = ["focus", "blur", "select", "keyup", "mouseup", "input", "keydown", "compositionstart", "compositionend"];
    events.forEach((event) => ta.addEventListener(event, restart));
    document.addEventListener("selectionchange", restart);
    window.addEventListener("resize", restart);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restart);
    observer?.observe(ta);
    restart();
    return () => {
      clearTimeout(timer);
      observer?.disconnect();
      events.forEach((event) => ta.removeEventListener(event, restart));
      document.removeEventListener("selectionchange", restart);
      window.removeEventListener("resize", restart);
      if (previous === null) ta.removeAttribute("aria-describedby");
      else ta.setAttribute("aria-describedby", previous);
    };
  }, [text, empty, readOnly, textareaRef, panelOpen, id]);

  if (readOnly) return null;
  return <>
    <span id={id} className="sr-only">{t("{shortcut} — техлид предложит задачу; поставьте курсор в абзац или выделите текст", { shortcut })}</span>
    <div ref={mirrorRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 whitespace-pre-wrap break-words" style={{ overflowWrap: "break-word" }}>
      {mirrorParts(text).map((part, i) => part.kind === "text" ? part.text : <span key={i} data-mirror-para={part.para} />)}
    </div>
    {top !== null && !panelOpen && <div data-slot="doc-hint" aria-hidden="true"
      className={`pointer-events-none absolute text-xs text-muted-foreground ${empty ? "left-0" : "right-0 -translate-y-full bg-background/90"}`}
      style={{ top }}>
      <span className="inline-flex items-center gap-1">{tNodes("{shortcut} — техлид предложит задачу", { shortcut: <Kbd key="shortcut">{shortcut}</Kbd> })}</span>
      {empty && <p className="mt-1">{t("поставьте курсор в абзац или выделите текст")}</p>}
    </div>}
  </>;
}
