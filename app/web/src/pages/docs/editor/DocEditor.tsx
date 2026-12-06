import { useCallback, useLayoutEffect } from "react";
import { AlertTriangleIcon, LockIcon } from "lucide-react";
import type { WorkDoc } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { isMac } from "@/components/app";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { t, tNodes } from "@/i18n";
import { ago } from "../../../format.ts";
import { docAuthorLabel } from "../list/labels.ts";
import type { DocEditorHandle } from "./useDocEditor.ts";
import { FormatToolbar } from "./FormatToolbar.tsx";
import { applyFormatTo } from "./format.ts";

export interface DocEditorProps {
  editor: DocEditorHandle;
  doc: WorkDoc;
}

/**
 * Редактор рабочего документа: textarea на всю высоту без внутренней прокрутки (чтобы поля справа
 * шли вровень с абзацами), строка состояния автосохранения и плашка конфликта при одновременной правке.
 */
export function DocEditor({ editor, doc }: DocEditorProps) {
  const { text, version, status, readOnly, conflict, dismissConflict, retrySave, setText, textareaRef } = editor;

  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [textareaRef]);

  useLayoutEffect(() => {
    syncHeight();
  }, [text, syncHeight]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (typeof ResizeObserver !== "undefined") {
      let lastWidth = el.clientWidth;
      const ro = new ResizeObserver(() => {
        if (el.clientWidth !== lastWidth) {
          lastWidth = el.clientWidth;
          syncHeight();
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", syncHeight);
    return () => window.removeEventListener("resize", syncHeight);
  }, [textareaRef, syncHeight]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <div data-slot="doc-status" role="status" aria-live="polite" className="flex flex-wrap items-center gap-2">
          {readOnly ? (
            <span className="inline-flex items-center gap-1">
              <LockIcon className="size-3.5" aria-hidden="true" />
              <span>{t("только чтение")}</span>
              <span aria-hidden="true">·</span>
              <span>{t("версия {n}", { n: version })}</span>
            </span>
          ) : status.kind === "saving" ? (
            <span>{t("сохраняю…")}</span>
          ) : status.kind === "error" ? (
            <>
              <span className="text-destructive">{t("не сохранено: {message}", { message: status.message })}</span>
              <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={retrySave}>
                {t("Повторить")}
              </Button>
            </>
          ) : (
            <span>{t("сохранено · версия {n}", { n: status.version })}</span>
          )}
        </div>
        <p className="m-0 flex flex-wrap items-center gap-x-2">
          <span>
            {tNodes("изменён {time}", {
              time: (
                <time key="time" dateTime={doc.updated} title={doc.updated}>
                  {ago(doc.updated)}
                </time>
              ),
            })}
          </span>
          <span aria-hidden="true">·</span>
          <span>{docAuthorLabel(doc)}</span>
        </p>
      </div>

      {conflict ? (
        <Alert
          data-slot="doc-conflict"
          className="border-warning/40 bg-warning/10 text-foreground [&>svg]:text-warning"
        >
          <AlertTriangleIcon aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-foreground">
            <span>{t("Документ меняли с другого устройства — проверьте отмеченный абзац")}</span>
            <Button type="button" variant="outline" size="sm" onClick={dismissConflict}>
              {t("Понятно")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {!readOnly ? <FormatToolbar textareaRef={textareaRef} setText={setText} /> : null}

      <textarea
        ref={textareaRef}
        data-slot="doc-body"
        aria-label={t("Текст документа")}
        rows={1}
        value={text}
        readOnly={readOnly}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (readOnly || e.nativeEvent.isComposing || e.altKey || e.shiftKey || !(isMac() ? e.metaKey : e.ctrlKey)) return;
          const kind = e.code === "KeyB" ? "bold" : e.code === "KeyI" ? "italic" : null;
          if (!kind) return;
          e.preventDefault();
          e.stopPropagation();
          applyFormatTo(e.currentTarget, kind, setText);
        }}
        placeholder={readOnly ? t("Документ пуст") : t("Начните писать…")}
        className={cn(
          "field-sizing-content min-h-[60vh] w-full resize-none overflow-hidden rounded-md border border-transparent bg-transparent px-0 py-1 font-sans text-[15px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70",
          readOnly && "cursor-default",
        )}
      />
    </div>
  );
}
