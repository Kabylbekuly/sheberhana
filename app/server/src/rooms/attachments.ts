import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MessageAttachmentsSchema } from "@sheberhana/shared";
import type { MessageAttachment } from "@sheberhana/shared";
import { taskFilesDir } from "../core/attachments.ts";

// Файлы чата проекта (SPR-45-SERVER-TG_ROOM_MEDIA): скриншоты, логи и голосовые из группы Telegram и с сайта.
// Лежат рядом с вложениями задач: `<filesDir>/rooms/<комната>/<номер темы | general>/<имя>`.
// Имя файла даёт сервис (`<источник>-<ключ>.<расширение>`), а не Telegram и не браузер; тип — по содержимому
// (сигнатура файла), расширение — от типа. Разрешены картинки, видео, аудио, PDF, ZIP и текст; SVG и HTML — нет.
// Отдача — api/rooms-files.ts: путь собирается из комнаты проекта и проверенных частей, выйти из папки нельзя.

/** Предел одного файла чата, байт: столько отдаёт getFile Bot API. */
export const ROOM_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** Папка «общий чат» (сообщения без темы). */
export const GENERAL_SEG = "general";

/** Разрешённые типы: MIME → расширение файла на диске. */
export const ROOM_FILE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "text/plain": "txt",
};

const EXT_TYPES: Record<string, string> = Object.fromEntries(Object.entries(ROOM_FILE_TYPES).map(([t, e]) => [e, t]));

/** Имя файла на диске: источник, ключ (латиница, цифры, _ и -), расширение из списка. */
const STORED_RE = /^[a-z]{2,8}-[A-Za-z0-9_-]{1,80}\.([a-z0-9]{2,4})$/;
const SEG_RE = /^(?:general|[1-9]\d{0,8})$/;

const startsWith = (buf: Buffer, bytes: number[], at = 0) => buf.length >= at + bytes.length && bytes.every((b, i) => buf[at + i] === b);

/** Текст ли это: UTF-8 без нулевых байтов и почти без управляющих символов (смотрятся первые 64 КБ). */
function looksLikeText(buf: Buffer): boolean {
  const head = buf.subarray(0, 64 * 1024);
  if (head.length === 0 || head.includes(0)) return false;
  let ctrl = 0;
  for (const b of head) if (b < 9 || (b > 13 && b < 32 && b !== 27)) ctrl++;
  if (ctrl > head.length / 100) return false;
  // обрезанный по 64 КБ последний символ не считается ошибкой
  const text = head.toString("utf8");
  const bad = (text.match(/�/g) ?? []).length;
  return bad <= 1;
}

/** Тип файла по содержимому; неразрешённый или неизвестный — null. */
export function sniffType(buf: Buffer): string | null {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buf, [0x50, 0x4b, 0x05, 0x06])) return "application/zip";
  if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (startsWith(buf, [0x4f, 0x67, 0x67, 0x53])) return "audio/ogg";
  if (startsWith(buf, [0x49, 0x44, 0x33]) || (buf.length > 1 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) return "audio/mpeg";
  if (startsWith(buf, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = buf.subarray(8, 12).toString("latin1");
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("M4A")) return "audio/mp4";
    return "video/mp4";
  }
  return looksLikeText(buf) ? "text/plain" : null;
}

/** MIME по расширению имени на диске (для отдачи); не наше — null. */
export function storedType(name: string): string | null {
  const m = STORED_RE.exec(name);
  return m ? (EXT_TYPES[m[1]!] ?? null) : null;
}

/** Ключ файла в имени: id Telegram, если он безопасен, иначе его хэш. */
export function fileKey(raw: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

/** Имя на диске: `<источник>-<ключ>.<расширение по типу>`. */
export function storedName(source: string, key: string, mime: string): string {
  return `${source}-${fileKey(key)}.${ROOM_FILE_TYPES[mime] ?? "bin"}`;
}

/** Папка темы (номер) или общего чата в комнате. */
export function roomFilesDir(filesDir: string, roomId: number, seg: string): string {
  return path.join(filesDir, "rooms", String(roomId), seg);
}

/** Часть пути для темы: номер темы или general. */
export const topicSeg = (topicNum: number | null): string => (topicNum === null ? GENERAL_SEG : String(topicNum));

/** Адрес файла на сервисе. */
export function roomFileUrl(pid: number, seg: string, name: string): string {
  return `/api/projects/${pid}/room/files/${seg}/${encodeURIComponent(name)}`;
}

/** Части адреса файла чата этого проекта; чужой адрес или ссылка наружу — null. */
export function parseRoomFileUrl(pid: number, url: string | undefined): { seg: string; name: string } | null {
  if (!url) return null;
  const m = new RegExp(`^/api/projects/${pid}/room/files/([^/?#]+)/([^/?#]+)$`).exec(url);
  if (!m) return null;
  let name: string;
  try {
    name = decodeURIComponent(m[2]!);
  } catch {
    return null;
  }
  return SEG_RE.test(m[1]!) && STORED_RE.test(name) ? { seg: m[1]!, name } : null;
}

/**
 * Путь файла комнаты или null, если часть пути небезопасна: seg — general или номер темы, имя — только сервисное
 * (`tg-…`, `site-…`), и итоговый путь обязан лежать внутри папки комнаты.
 */
export function roomFilePath(filesDir: string, roomId: number, seg: string, name: string): string | null {
  if (!SEG_RE.test(seg) || !STORED_RE.test(name)) return null;
  const root = path.resolve(filesDir, "rooms", String(roomId));
  const file = path.resolve(root, seg, name);
  return file.startsWith(root + path.sep) ? file : null;
}

/** Записать файл (через временный); уже есть — не трогать. Возвращает true, если файл записан сейчас. */
export async function saveRoomFile(filesDir: string, roomId: number, seg: string, name: string, data: Buffer): Promise<boolean> {
  const file = roomFilePath(filesDir, roomId, seg, name);
  if (!file) throw new Error(`небезопасное имя файла ${name.slice(0, 50)}`);
  if (await fs.stat(file).then((s) => s.isFile(), () => false)) return false;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
  return true;
}

/** Показываемое имя: без пути и служебных символов, не длиннее 120 знаков; пусто — запасное. */
export function displayName(raw: string | undefined, fallback: string): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const clean = base
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>:"|?*`]/g, "")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return clean === "" ? fallback : clean;
}

/** Дописать вложения к сообщению чата (команда группы записала сообщение до скачивания файла). */
export function appendMessageAttachments(db: DatabaseSync, messageId: number, add: MessageAttachment[]): void {
  if (add.length === 0) return;
  const r = db.prepare("SELECT attachments FROM room_messages WHERE id = ?").get(messageId) as { attachments: string } | undefined;
  if (!r) return;
  let cur: MessageAttachment[] = [];
  try {
    const v = MessageAttachmentsSchema.safeParse(JSON.parse(r.attachments));
    if (v.success) cur = v.data;
  } catch {
    // кривые данные — заменяются новыми
  }
  const next = MessageAttachmentsSchema.parse([...cur, ...add].slice(0, 10));
  db.prepare("UPDATE room_messages SET attachments = ? WHERE id = ?").run(JSON.stringify(next), messageId);
}

/**
 * Картинки темы для задачи из обращения: вложения сообщений темы с адресом файла чата этого проекта
 * и типом image/* → копии во вложения задачи (`<filesDir>/<проект>/<задача>/чат-<имя>`). Уже скопированные не трогаются.
 * Возвращает имена скопированных сейчас.
 */
export async function copyTopicShotsToTask(db: DatabaseSync, filesDir: string, pid: number, topicId: number, taskId: string): Promise<string[]> {
  const t = db.prepare("SELECT room_id, num FROM topics WHERE id = ?").get(topicId) as { room_id: number; num: number } | undefined;
  if (!t) return [];
  const rows = db.prepare("SELECT attachments FROM room_messages WHERE topic_id = ? AND attachments != '[]' ORDER BY id").all(topicId) as {
    attachments: string;
  }[];
  const dest = taskFilesDir(filesDir, pid, taskId);
  const out: string[] = [];
  for (const r of rows) {
    let list: MessageAttachment[];
    try {
      const v = MessageAttachmentsSchema.safeParse(JSON.parse(r.attachments));
      list = v.success ? v.data : [];
    } catch {
      continue;
    }
    for (const a of list) {
      const ref = parseRoomFileUrl(pid, a.url);
      if (!ref || ref.seg !== String(t.num) || !storedType(ref.name)?.startsWith("image/")) continue;
      const from = roomFilePath(filesDir, Number(t.room_id), ref.seg, ref.name);
      if (!from) continue;
      const name = `чат-${ref.name}`;
      const to = path.join(dest, name);
      if (await fs.stat(to).then(() => true, () => false)) continue;
      if (!(await fs.stat(from).then((s) => s.isFile(), () => false))) continue;
      await fs.mkdir(dest, { recursive: true });
      await fs.copyFile(from, to);
      out.push(name);
    }
  }
  return out;
}

/** Пути картинок темы на диске (только чтение) — для хода агента и задачи. */
export async function topicShotPaths(filesDir: string, roomId: number, topicNum: number): Promise<string[]> {
  const dir = roomFilesDir(filesDir, roomId, String(topicNum));
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  return names
    .filter((n) => storedType(n)?.startsWith("image/"))
    .sort()
    .map((n) => path.join(dir, n));
}
