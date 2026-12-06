import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { DocMarginLink } from "@sheberhana/shared";

import { InlineError } from "@/components/app";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { useTaskPanelClick } from "../../task/panel-navigation.tsx";
import type { DocEditorHandle } from "../editor/useDocEditor.ts";
import { MarginLabel } from "./MarginLabel.tsx";
import { copyMirrorStyle, measureParaTops, mirrorParts, stackLabels } from "./measure.ts";
import type { DocMarginState } from "./useDocMargin.ts";

/** Промежуток между метками, которые сдвинулись друг под друга, px. */
const LABEL_GAP = 6;

interface Layout {
  tops: number[];
  height: number;
}

function sameLayout(a: Layout, b: Layout): boolean {
  return a.height === b.height && a.tops.length === b.tops.length && a.tops.every((top, i) => top === b.tops[i]);
}

/**
 * Поля документа справа от текста: метки задач вровень с абзацами своих якорей. Верх абзаца берётся
 * из скрытого зеркального блока textarea; пересчёт — на правку текста и смену ширины. На узком экране
 * колонка уходит под текст, и метки идут списком по порядку абзацев.
 */
export function DocMargin({ pid, editor, margin }: { pid: number; editor: DocEditorHandle; margin: DocMarginState }) {
  const { text, textareaRef } = editor;
  const { placed } = margin;
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const [layout, setLayout] = useState<Layout>({ tops: [], height: 0 });
  const onClickCapture = useTaskPanelClick();

  // замер: верх абзаца в зеркале + сдвиг textarea относительно списка меток
  const measure = useCallback(() => {
    const ta = textareaRef.current;
    const mirror = mirrorRef.current;
    const list = listRef.current;
    if (!ta || !mirror || !list) return;
    copyMirrorStyle(ta, mirror);
    const paraTops = measureParaTops(mirror);
    const base = ta.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const items = Array.from(list.children) as HTMLElement[];
    const wanted = placed.map((p) => base + (paraTops[p.para] ?? 0));
    const heights = placed.map((_, i) => items[i]?.offsetHeight ?? 0);
    const tops = stackLabels(wanted, heights, LABEL_GAP).map((top) => Math.max(0, Math.round(top)));
    const last = tops.length - 1;
    const next = { tops, height: last >= 0 ? tops[last]! + (heights[last] ?? 0) : 0 };
    setLayout((prev) => (sameLayout(prev, next) ? prev : next));
  }, [placed, textareaRef]);

  useLayoutEffect(() => {
    measure();
  }, [measure, text]);

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => measure());
      ro.observe(ta);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [textareaRef, measure]);

  const listStyle = { "--margin-h": `${layout.height}px` } as CSSProperties;

  return (
    <div className="relative flex min-w-0 flex-col gap-2">
      {/* Зеркало шириной с textarea шире колонки полей: обёртка по размеру колонки обрезает его, иначе страница
          прокручивается вбок (1024 px). Смещения абзацев считаются внутри зеркала и от обёртки не зависят. */}
      <div
        aria-hidden="true"
        data-slot="doc-mirror-clip"
        className="pointer-events-none invisible absolute inset-0 -z-10 overflow-hidden"
      >
        <div
          ref={mirrorRef}
          data-slot="doc-mirror"
          className="absolute top-0 left-0 overflow-hidden break-words whitespace-pre-wrap"
        >
          {mirrorParts(text).map((p, i) =>
            p.kind === "text" ? (
              <span key={i}>{p.text}</span>
            ) : (
              <span key={i} data-mirror-para={p.para} />
            ),
          )}
        </div>
      </div>

      <h2 className="m-0 text-sm font-medium lg:sr-only">{t("Задачи документа")}</h2>
      {margin.isError ? (
        <div className="flex flex-col items-start gap-1">
          <InlineError error={margin.error} title={t("Поля не загрузились")} />
          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={margin.refetch}>
            {t("Повторить")}
          </Button>
        </div>
      ) : margin.isPending ? (
        <p className="m-0 text-xs text-muted-foreground">{t("Загрузка полей…")}</p>
      ) : placed.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">{t("Задач у абзацев пока нет")}</p>
      ) : null}

      <ul
        ref={listRef}
        data-slot="doc-margin-labels"
        aria-label={t("Метки задач")}
        onClickCapture={onClickCapture}
        style={listStyle}
        className="m-0 flex list-none flex-col gap-2 p-0 lg:relative lg:block lg:min-h-(--margin-h)"
      >
        {placed.map(({ link, para }, i) => (
          <li
            key={link.id}
            data-para={para}
            data-top={layout.tops[i] ?? 0}
            style={{ "--label-top": `${layout.tops[i] ?? 0}px` } as CSSProperties}
            className="min-w-0 lg:absolute lg:inset-x-0 lg:top-(--label-top)"
          >
            <MarginLabel pid={pid} link={link} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** «Отвязанные» под текстом: связи, абзац которых удалён, а задача осталась. */
export function DocDetached({ pid, links }: { pid: number; links: readonly DocMarginLink[] }) {
  const onClickCapture = useTaskPanelClick();
  if (links.length === 0) return null;
  return (
    <section data-slot="doc-detached" aria-labelledby="doc-detached-title" className="flex flex-col gap-2 border-t pt-4">
      <h2 id="doc-detached-title" className="m-0 text-sm font-medium">
        {t("Отвязанные")}
      </h2>
      <p className="m-0 text-xs text-muted-foreground">{t("Абзац удалён из текста, а связь с задачей осталась.")}</p>
      <ul onClickCapture={onClickCapture} className="m-0 grid list-none grid-cols-1 gap-2 p-0 sm:grid-cols-2 lg:grid-cols-3">
        {links.map((link) => (
          <li key={link.id} className="min-w-0">
            <MarginLabel pid={pid} link={link} />
          </li>
        ))}
      </ul>
    </section>
  );
}
