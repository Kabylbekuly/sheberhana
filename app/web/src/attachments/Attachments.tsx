import { useRef, useState, type DragEvent } from "react";
import { FileIcon, FilmIcon, PaperclipIcon, XIcon } from "lucide-react";
import { isImageName, isVideoName } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/app";
import type { TaskFiles } from "./useTaskFiles.ts";

const kb = (n: number) =>
  n < 1024 * 1024 ? t("{n} КБ", { n: Math.max(1, Math.round(n / 1024)) }) : t("{n} МБ", { n: (n / 1024 / 1024).toFixed(1) });

/** Файлы из события перетаскивания или вставки. */
export function filesOf(list: FileList | DataTransferItemList | null | undefined): File[] {
  if (!list) return [];
  const out: File[] = [];
  for (const it of Array.from(list as ArrayLike<File | DataTransferItem>)) {
    if (it instanceof File) out.push(it);
    else if (it.kind === "file") {
      const f = it.getAsFile();
      if (f) out.push(f);
    }
  }
  return out;
}

/** Markdown-ссылка на вложение: картинка и видео — `![](…)`, остальное — обычная ссылка. */
export function attachmentLink(name: string): string {
  return isImageName(name) || isVideoName(name) ? `![${name}](attachment:${name})` : `[${name}](attachment:${name})`;
}

export interface AttachmentsProps {
  files: TaskFiles;
  /** Вставить ссылку на файл в текст задачи; нет — кнопки «В текст» нет. */
  onInsert?: (names: string[]) => void;
  className?: string;
}

/** Вложения задачи: миниатюры, загрузка кнопкой и перетаскиванием, удаление. */
export function Attachments({ files, onInsert, className }: AttachmentsProps) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  function take(list: File[]) {
    const names = files.add(list);
    if (names.length && onInsert) onInsert(names);
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    take(filesOf(e.dataTransfer.files));
  }

  return (
    <section
      aria-label={t("Вложения")}
      data-slot="attachments"
      className={cn("flex flex-col gap-2 rounded-md border border-dashed border-border p-3", over && "border-primary bg-primary/5", className)}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("Вложения")}</h3>
        <span className="text-xs text-muted-foreground">{t("скриншоты, фото, видео — перетащите сюда или вставьте ⌘V в текст")}</span>
        <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={() => input.current?.click()}>
          <PaperclipIcon aria-hidden="true" /> {t("Добавить файл")}
        </Button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept="image/*,video/*,*/*"
          aria-label={t("Выбрать файлы")}
          onChange={(e) => {
            take(filesOf(e.target.files));
            e.target.value = "";
          }}
        />
      </div>
      {files.error ? <InlineError error={files.error} /> : null}
      {files.items.length ? (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2 p-0">
          {files.items.map((f) => (
            <li key={f.name} className="group relative flex min-w-0 flex-col gap-1 rounded-md border border-border p-1">
              <a href={f.url} target="_blank" rel="noreferrer" className="block aspect-video overflow-hidden rounded-sm bg-muted">
                {isImageName(f.name) ? (
                  <img src={f.url} alt={f.name} className="size-full object-cover" />
                ) : isVideoName(f.name) ? (
                  <span className="flex size-full items-center justify-center text-muted-foreground">
                    <FilmIcon aria-hidden="true" />
                  </span>
                ) : (
                  <span className="flex size-full items-center justify-center text-muted-foreground">
                    <FileIcon aria-hidden="true" />
                  </span>
                )}
              </a>
              <span className="truncate text-xs" title={f.name}>
                {f.name}
              </span>
              <span className="text-[11px] text-muted-foreground">{f.pending ? t("загружается…") : kb(f.size)}</span>
              <div className="flex gap-1">
                {onInsert ? (
                  <Button type="button" size="sm" variant="ghost" className="h-6 px-1.5 text-xs" onClick={() => onInsert([f.name])}>
                    {t("В текст")}
                  </Button>
                ) : null}
              </div>
              <button
                type="button"
                aria-label={t("Удалить {name}", { name: f.name })}
                className="absolute top-1 right-1 rounded-sm bg-background/80 p-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                onClick={() => void files.remove(f.name)}
              >
                <XIcon aria-hidden="true" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
