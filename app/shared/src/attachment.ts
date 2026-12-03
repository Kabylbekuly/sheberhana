import { z } from "zod";

/**
 * Вложения задачи: скриншоты, фото, видео и другие файлы владельца. Лежат на диске сервиса,
 * в тексте задачи на них ссылаются как `attachment:<имя>` (`![](attachment:shot.png)`).
 */

/** Предел одного файла, байт (видео с экрана — десятки мегабайт). */
export const ATTACHMENT_MAX_BYTES = 200 * 1024 * 1024;

/** Схема ссылки на вложение в тексте задачи. */
export const ATTACHMENT_SCHEME = "attachment:";

export const AttachmentSchema = z.object({
  name: z.string().min(1),
  size: z.number().int().min(0),
  /** MIME-тип по расширению; неизвестное — `application/octet-stream`. */
  type: z.string(),
  /** Адрес файла на сервисе. */
  url: z.string(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp"];
const VIDEO_EXT = ["mp4", "webm", "mov", "m4v", "ogv"];

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/mp4",
  ogv: "video/ogg",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
};

function ext(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

export const isImageName = (name: string): boolean => IMAGE_EXT.includes(ext(name));
export const isVideoName = (name: string): boolean => VIDEO_EXT.includes(ext(name));
export const attachmentType = (name: string): string => MIME[ext(name)] ?? "application/octet-stream";

/**
 * Безопасное имя файла: без пути, без управляющих и служебных символов, не длиннее 120 знаков.
 * Сайт и сервис считают имя одинаково, поэтому ссылку в тексте можно вставить ещё до загрузки.
 */
export function safeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  let name = base
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>:"|?*()[\]#%&{}$!'`;=+^~]/g, "")
    .replace(/\s+/g, "-")
    .replace(/^\.+/, "")
    .replace(/-+/g, "-");
  if (name.length > 120) {
    const e = ext(name);
    name = e ? `${name.slice(0, 119 - e.length)}.${e}` : name.slice(0, 120);
  }
  return name || "file";
}

/** Имя, которого ещё нет среди `taken`: `shot.png` → `shot-2.png`. */
export function uniqueFileName(name: string, taken: Iterable<string>): string {
  const set = new Set(taken);
  if (!set.has(name)) return name;
  const e = ext(name);
  const stem = e ? name.slice(0, -(e.length + 1)) : name;
  for (let i = 2; ; i++) {
    const next = e ? `${stem}-${i}.${e}` : `${stem}-${i}`;
    if (!set.has(next)) return next;
  }
}
