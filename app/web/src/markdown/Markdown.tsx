import { useMemo, type MouseEvent } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { ATTACHMENT_SCHEME, isVideoName } from "@sheberhana/shared";
import { t } from "@/i18n";
import { applyLinks, type LinkResolver } from "./links.ts";
import { VARIANTS_TITLE, isChosenTitle } from "./variants.ts";

/** Адрес вложения по имени из `attachment:<имя>`; нет такого — `undefined` (ссылка остаётся как есть). */
export type FileResolver = (name: string) => string | undefined;

/**
 * Понижает заголовки на уровень: `h1` → `h2`, …, `h5` → `h6`, `h6` остаётся `h6`.
 * Единственный `<h1>` страницы — её заголовок в шапке, поэтому `# …` в тексте — не `<h1>`.
 * Касается и заголовков из Markdown, и вставленных HTML-тегов.
 */
function demoteHeadings(root: DocumentFragment): void {
  for (const h of Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const level = Math.min(Number(h.tagName[1]) + 1, 6);
    if (level === Number(h.tagName[1])) continue;
    const next = h.ownerDocument.createElement(`h${level}`);
    for (const attr of Array.from(h.attributes)) next.setAttribute(attr.name, attr.value);
    next.append(...Array.from(h.childNodes));
    h.replaceWith(next);
  }
}

/** `attachment:<имя>` в ссылках и картинках → адрес файла (до очистки: DOMPurify не пускает чужие схемы). */
function resolveAttachments(src: string, files: FileResolver): string {
  const re = new RegExp(`(\\]\\(\\s*<?)${ATTACHMENT_SCHEME}([^)\\s>]+)`, "g");
  return src.replace(re, (all, pre: string, raw: string) => {
    let name = raw;
    try {
      name = decodeURIComponent(raw);
    } catch {
      // битый код — имя как есть
    }
    const url = files(name);
    return url ? `${pre}${url}` : all;
  });
}

/** Картинка с видеофайлом (`![](…/demo.mp4)`) → проигрыватель. */
function videosFromImages(root: HTMLElement): void {
  for (const img of Array.from(root.querySelectorAll("img"))) {
    const src = img.getAttribute("src") ?? "";
    const last = src.split("?")[0]?.split("/").pop() ?? "";
    let name = last;
    try {
      name = decodeURIComponent(last);
    } catch {
      // битый код — имя как есть
    }
    if (!isVideoName(name)) continue;
    const video = img.ownerDocument.createElement("video");
    video.setAttribute("src", src);
    video.setAttribute("controls", "");
    video.setAttribute("preload", "metadata");
    video.className = "max-h-[60vh] max-w-full rounded-md border border-border";
    if (img.alt) video.setAttribute("aria-label", img.alt);
    img.replaceWith(video);
  }
}

/**
 * Раздел «Варианты» (`## Варианты` → `<h3>` после понижения): варианты `###` становятся карточками рядом,
 * выбранный подсвечен. С `choosable` у невыбранных — кнопка «Выбрать», у выбранного — «Снять выбор».
 */
function variantCards(root: HTMLElement, choosable: boolean): void {
  const head = Array.from(root.querySelectorAll("h3")).find((h) => h.textContent?.trim() === VARIANTS_TITLE);
  if (!head) return;
  const doc = root.ownerDocument;
  const grid = doc.createElement("div");
  grid.className = "not-prose my-3 grid gap-3 md:grid-cols-2";
  grid.setAttribute("data-slot", "variants");
  let card: HTMLElement | null = null;
  let index = -1;
  let node = head.nextElementSibling;
  const intro: Element[] = [];
  while (node && !/^H[23]$/.test(node.tagName)) {
    const next = node.nextElementSibling;
    if (node.tagName === "H4") {
      index++;
      const chosen = isChosenTitle(node.textContent ?? "");
      card = doc.createElement("section");
      card.setAttribute("data-slot", "variant");
      card.setAttribute("data-variant", String(index));
      if (chosen) card.setAttribute("data-chosen", "true");
      card.className = chosen
        ? "flex min-w-0 flex-col gap-2 rounded-lg border-2 border-primary bg-primary/5 p-3"
        : "flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3";
      const top = doc.createElement("div");
      top.className = "flex items-start justify-between gap-2";
      node.classList.add("m-0!");
      top.append(node);
      if (choosable) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.setAttribute("data-variant-choose", String(index));
        btn.className = chosen
          ? "shrink-0 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent"
          : "shrink-0 rounded-md bg-primary px-2 py-0.5 text-xs text-primary-foreground hover:bg-primary/90";
        btn.textContent = chosen ? t("Снять выбор") : t("Выбрать");
        top.append(btn);
      }
      card.append(top);
      grid.append(card);
    } else if (card) {
      card.append(node);
    } else {
      intro.push(node);
    }
    node = next;
  }
  if (index < 0) return;
  for (const el of intro) head.after(el);
  (intro.at(-1) ?? head).after(grid);
  for (const img of Array.from(grid.querySelectorAll("img"))) img.classList.add("max-h-80", "rounded-md", "border", "border-border");
}

export interface MarkdownProps {
  text: string;
  links?: LinkResolver;
  /** Вложения задачи: `attachment:<имя>` → адрес файла; видео показываются проигрывателем. */
  files?: FileResolver;
  /** Выбор варианта в разделе «Варианты»; нет — кнопок выбора нет. */
  onChooseVariant?: (index: number) => void;
}

/**
 * Markdown → HTML (`marked`), очищенный `DOMPurify`, в `div.markdown`.
 * Заголовки текста понижены на уровень (`#` → `<h2>`), чтобы `<h1>` на странице был один.
 * С `links` ссылки `[[...]]` вне кода становятся ссылками; без него текст рендерится как раньше.
 */
export function Markdown({ text, links, files, onChooseVariant }: MarkdownProps) {
  const choosable = onChooseVariant !== undefined;
  const html = useMemo(() => {
    let src = links ? applyLinks(text, links) : text;
    if (files) src = resolveAttachments(src, files);
    const fragment = DOMPurify.sanitize(marked.parse(src, { async: false }), { RETURN_DOM_FRAGMENT: true });
    demoteHeadings(fragment);
    const box = document.createElement("div");
    box.append(fragment);
    videosFromImages(box);
    variantCards(box, choosable);
    return box.innerHTML;
  }, [text, links, files, choosable]);

  function onClick(e: MouseEvent<HTMLDivElement>) {
    const btn = (e.target as Element).closest?.("[data-variant-choose]");
    if (!btn || !onChooseVariant) return;
    e.preventDefault();
    onChooseVariant(Number(btn.getAttribute("data-variant-choose")));
  }

  return <div className="markdown" onClick={choosable ? onClick : undefined} dangerouslySetInnerHTML={{ __html: html }} />;
}
