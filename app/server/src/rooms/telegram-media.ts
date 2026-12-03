import fs from "node:fs";
import type { MessageAttachment } from "@sheberhana/shared";
import type { TgMessage } from "../notify/telegram.ts";
import { transcribeVoice } from "../notify/voice.ts";
import type { VoiceInput, VoiceResult } from "../notify/voice.ts";
import {
  ROOM_FILE_MAX_BYTES,
  displayName,
  parseRoomFileUrl,
  roomFilePath,
  roomFileUrl,
  saveRoomFile,
  sniffType,
  storedName,
  storedType,
} from "./attachments.ts";

// Файлы из группы Telegram в чат проекта и обратно (SPR-45-SERVER-TG_ROOM_MEDIA).
// Из группы: фото (самый большой размер), документ, видео, аудио, голосовое до 20 МБ (предел getFile) → файл темы
//   (rooms/attachments.ts), вложение сообщения {name, url, mime, size}; подпись — текст сообщения.
//   Имя на диске — `tg-<file_unique_id>.<расширение по содержимому>`: повтор того же файла не пишет второй.
//   Голосовое — расшифровка (notify/voice.ts, подменяется в тестах) с пометкой «(голосом)»; не настроена — «без расшифровки».
// В группу: вложение-файл чата этого проекта → sendPhoto (картинка) или sendDocument; чужие ссылки не отправляются.
// Содержимое файлов — данные: ничего не исполняется и не открывается.

/** Что нужно от канала Telegram: getFile и скачивание файла по file_path (токен остаётся в канале). */
export interface TelegramFileApi {
  callApi<T>(method: string, body: Record<string, unknown>): Promise<T>;
  downloadFile?(filePath: string, maxBytes: number): Promise<Buffer>;
}

/** Расшифровка голосового: по умолчанию локальный whisper (notify/voice.ts). */
export type Transcriber = (input: VoiceInput) => Promise<VoiceResult>;

interface TgFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
  width?: number;
  height?: number;
  duration?: number;
}

/** Сообщение Telegram с файлами (поля Bot API, которых нет в TgMessage уведомлений). */
export type TgMediaMessage = TgMessage & {
  photo?: TgFile[];
  document?: TgFile;
  video?: TgFile;
  audio?: TgFile;
  voice?: TgFile & { duration: number };
};

export const FILE_TOO_BIG = "Файл слишком большой: в чат попадают файлы до 20 МБ. Текст сообщения записан без вложения.";
export const FILE_BAD_TYPE = "Такой тип файла в чат не берётся (можно картинки, видео, аудио, PDF, ZIP и текст). Текст записан без вложения.";
export const FILE_FAILED = "Файл не удалось скачать из Telegram. Текст записан без вложения.";
/** Пометка расшифрованного голосового. */
export const VOICE_MARK = "(голосом)";
export const VOICE_NO_TEXT = "🎤 Голосовое сообщение (без расшифровки)";

type Kind = "photo" | "document" | "video" | "audio" | "voice";

/** Файл сообщения: фото — самый большой размер; нет файла — null. */
export function pickMedia(msg: TgMessage): { kind: Kind; file: TgFile } | null {
  const m = msg as TgMediaMessage;
  if (Array.isArray(m.photo) && m.photo.length > 0) {
    const area = (p: TgFile) => p.file_size ?? (p.width ?? 0) * (p.height ?? 0);
    return { kind: "photo", file: m.photo.reduce((a, b) => (area(b) > area(a) ? b : a)) };
  }
  if (m.voice) return { kind: "voice", file: m.voice };
  if (m.video) return { kind: "video", file: m.video };
  if (m.audio) return { kind: "audio", file: m.audio };
  if (m.document) return { kind: "document", file: m.document };
  return null;
}

export interface IngestResult {
  /** Текст сообщения: подпись, расшифровка голосового или пометка. */
  text: string;
  attachments: MessageAttachment[];
  /** Ответ в группу (файл не взят); нет — молчать. */
  notice?: string;
}

export interface TelegramMediaOptions {
  api: TelegramFileApi;
  filesDir: string;
  transcribe?: Transcriber;
  maxBytes?: number;
  log?: (msg: string) => void;
}

export interface TelegramMedia {
  has(msg: TgMessage): boolean;
  /** Скачать файл сообщения в папку темы (seg — номер темы или general) и собрать текст и вложение. */
  ingest(where: { project_id: number; room_id: number; seg: string }, msg: TgMessage, caption: string): Promise<IngestResult>;
  /** Файлы сообщения чата для отправки в группу: метод, поле и путь на диске. */
  outgoing(pid: number, roomId: number, attachments: MessageAttachment[]): OutgoingFile[];
}

export interface OutgoingFile {
  method: "sendPhoto" | "sendDocument";
  field: "photo" | "document";
  path: string;
  name: string;
  mime: string;
}

const KIND_LABEL: Record<Kind, string> = { photo: "📷 Скриншот", document: "📎 Файл", video: "🎬 Видео", audio: "🎵 Аудио", voice: "🎤 Голосовое" };

export function createTelegramMedia(opts: TelegramMediaOptions): TelegramMedia {
  const maxBytes = opts.maxBytes ?? ROOM_FILE_MAX_BYTES;
  const transcribe = opts.transcribe ?? ((input: VoiceInput) => transcribeVoice(input));
  const log = (m: string) => opts.log?.(`telegram/файлы: ${m}`);

  async function download(file: TgFile): Promise<Buffer | "too_big"> {
    if (file.file_size !== undefined && file.file_size > maxBytes) return "too_big";
    const info = await opts.api.callApi<{ file_path?: string; file_size?: number }>("getFile", { file_id: file.file_id });
    if (info.file_size !== undefined && info.file_size > maxBytes) return "too_big";
    if (!info.file_path) throw new Error("getFile: нет file_path");
    if (!opts.api.downloadFile) throw new Error("канал Telegram не умеет скачивать файлы");
    const data = await opts.api.downloadFile(info.file_path, maxBytes);
    return data.length > maxBytes ? "too_big" : data;
  }

  async function ingest(where: { project_id: number; room_id: number; seg: string }, msg: TgMessage, caption: string): Promise<IngestResult> {
    const media = pickMedia(msg);
    if (!media) return { text: caption, attachments: [] };
    const { kind, file } = media;
    const fallbackText = caption !== "" ? caption : kind === "voice" ? VOICE_NO_TEXT : KIND_LABEL[kind];
    let data: Buffer | "too_big";
    try {
      data = await download(file);
    } catch (err) {
      log(`сообщение ${msg.message_id}: ${err instanceof Error ? err.message : String(err)}`);
      return { text: fallbackText, attachments: [], notice: FILE_FAILED };
    }
    if (data === "too_big") return { text: fallbackText, attachments: [], notice: FILE_TOO_BIG };
    const mime = sniffType(data);
    if (!mime) return { text: fallbackText, attachments: [], notice: FILE_BAD_TYPE };
    const name = storedName("tg", file.file_unique_id ?? file.file_id, mime);
    await saveRoomFile(opts.filesDir, where.room_id, where.seg, name, data);
    const shown = kind === "document" || kind === "audio" ? displayName(file.file_name, name) : name;
    const attachment: MessageAttachment = { name: shown, url: roomFileUrl(where.project_id, where.seg, name), mime, size: data.length };
    if (kind !== "voice") return { text: caption !== "" ? caption : `${KIND_LABEL[kind]}`, attachments: [attachment] };
    const r = await transcribe({ audio: data, ext: `.${name.split(".").pop()}`, durationSec: file.duration }).catch(
      (err): VoiceResult => ({ ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) }),
    );
    if (r.ok) return { text: `${r.text} ${VOICE_MARK}`, attachments: [attachment] };
    if (r.reason !== "not_configured") log(`голосовое ${msg.message_id}: ${r.message}`);
    return { text: caption !== "" ? `${caption}\n\n${VOICE_NO_TEXT}` : VOICE_NO_TEXT, attachments: [attachment] };
  }

  function outgoing(pid: number, roomId: number, attachments: MessageAttachment[]): OutgoingFile[] {
    const out: OutgoingFile[] = [];
    for (const a of attachments) {
      const ref = parseRoomFileUrl(pid, a.url);
      if (!ref) continue;
      const file = roomFilePath(opts.filesDir, roomId, ref.seg, ref.name);
      const mime = storedType(ref.name);
      if (!file || !mime || !fs.existsSync(file)) continue;
      const photo = mime.startsWith("image/") && mime !== "image/gif";
      out.push({ method: photo ? "sendPhoto" : "sendDocument", field: photo ? "photo" : "document", path: file, name: displayName(a.name, ref.name), mime });
    }
    return out;
  }

  return { has: (msg) => pickMedia(msg) !== null, ingest, outgoing };
}

/** Тело запроса отправки файла: сам файл (multipart собирает канал) и подпись. */
export function fileBody(f: OutgoingFile): Record<string, unknown> {
  const data = fs.readFileSync(f.path);
  return { [f.field]: new File([data], f.name, { type: f.mime }) };
}
