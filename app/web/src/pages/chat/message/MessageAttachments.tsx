import { useState } from "react";
import { FileIcon, MicIcon, SendIcon } from "lucide-react";
import type { MessageAttachment, RoomMessageView } from "@sheberhana/shared";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { PHONE_SAFE_DIALOG } from "../telegram/TelegramDialog.tsx";

// Источник и вложения сообщения чата (SPR-45). Вложение — только описание (shared/src/room.ts: имя, ссылка,
// тип, размер); файл отдаёт сервис по `url`. Расшифровка голосового — текст самого сообщения.

export type AttachmentKind = "image" | "audio" | "file";

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;
const AUDIO_EXT = /\.(?:ogg|oga|opus|mp3|m4a|wav|webm)$/i;

/** Картинка, звук (голосовое) или прочий файл — по типу, а без типа по расширению имени. */
export function attachmentKind(a: MessageAttachment): AttachmentKind {
  const mime = (a.mime ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime) return "file";
  if (IMAGE_EXT.test(a.name)) return "image";
  if (AUDIO_EXT.test(a.name)) return "audio";
  return "file";
}

/** «12 КБ», «3.4 МБ». */
export function sizeText(n: number): string {
  if (n < 1024) return t("{n} Б", { n });
  if (n < 1024 * 1024) return t("{n} КБ", { n: Math.round(n / 1024) });
  return t("{n} МБ", { n: (n / 1024 / 1024).toFixed(1) });
}

/** Значок источника: сообщение пришло из группы Telegram. С сайта — ничего. */
export function SourceBadge({ message }: { message: Pick<RoomMessageView, "source"> }) {
  if (message.source !== "telegram") return null;
  return (
    <span data-part="source" data-source="telegram" title={t("Из группы Telegram")} className="inline-flex items-center gap-0.5 self-center text-[11px] text-info">
      <SendIcon aria-hidden="true" className="size-3" />
      <span className="sr-only sm:not-sr-only">Telegram</span>
    </span>
  );
}

/** Превью картинки; по клику — во весь размер в окне. Без ссылки — просто имя. */
function ImageItem({ a }: { a: MessageAttachment }) {
  const [open, setOpen] = useState(false);
  if (!a.url) return <span>{a.name}</span>;
  return (
    <>
      <button
        type="button"
        data-part="attachment-image"
        aria-label={t("Открыть картинку {name}", { name: a.name })}
        className="block cursor-zoom-in overflow-hidden rounded-md border border-border bg-muted p-0"
        onClick={() => setOpen(true)}
      >
        <img src={a.url} alt={a.name} loading="lazy" className="block max-h-40 max-w-[min(16rem,100%)] object-contain" />
      </button>
      {open ? (
        <Dialog open onOpenChange={(next) => !next && setOpen(false)}>
          <DialogContent data-part="attachment-full" aria-describedby={undefined} className={`${PHONE_SAFE_DIALOG} p-3 sm:max-w-[min(90vw,64rem)]`}>
            <DialogTitle className="pr-6 text-sm [overflow-wrap:anywhere]">{a.name}</DialogTitle>
            <img src={a.url} alt={a.name} className="mx-auto block max-h-[80dvh] max-w-full object-contain" />
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}

/** Голосовое или аудиофайл: плеер; расшифровка — текст сообщения (подпись об этом, если он есть). */
function AudioItem({ a, transcript }: { a: MessageAttachment; transcript: boolean }) {
  return (
    <div data-part="attachment-audio" className="flex min-w-0 flex-col gap-0.5">
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <MicIcon aria-hidden="true" className="size-3" />
        {a.name}
      </span>
      {a.url ? <audio controls preload="none" src={a.url} aria-label={t("Голосовое {name}", { name: a.name })} className="h-8 max-w-full" /> : null}
      {transcript ? <span className="text-muted-foreground">{t("Расшифровка — в тексте сообщения")}</span> : null}
    </div>
  );
}

function FileItem({ a }: { a: MessageAttachment }) {
  const label = (
    <>
      <FileIcon aria-hidden="true" className="size-3 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{a.name}</span>
      {a.size !== undefined ? <span className="text-muted-foreground">· {sizeText(a.size)}</span> : null}
    </>
  );
  return a.url ? (
    <a data-part="attachment-file" href={a.url} target="_blank" rel="noreferrer" download={a.name} className="inline-flex min-w-0 items-center gap-1">
      {label}
    </a>
  ) : (
    <span data-part="attachment-file" className="inline-flex min-w-0 items-center gap-1">
      {label}
    </span>
  );
}

/** Вложения сообщения: превью картинок (клик — во весь размер), голосовые — плеер, остальное — ссылкой. */
export function MessageAttachments({ message }: { message: Pick<RoomMessageView, "attachments" | "text"> }) {
  if (message.attachments.length === 0) return null;
  const hasText = message.text.trim() !== "";
  return (
    <ul aria-label={t("Вложения")} className="m-0 flex min-w-0 list-none flex-wrap items-start gap-2 p-0 text-xs">
      {message.attachments.map((a, i) => {
        const kind = attachmentKind(a);
        return (
          <li key={i} data-kind={kind} className="min-w-0 max-w-full">
            {kind === "image" ? <ImageItem a={a} /> : kind === "audio" ? <AudioItem a={a} transcript={hasText} /> : <FileItem a={a} />}
          </li>
        );
      })}
    </ul>
  );
}
