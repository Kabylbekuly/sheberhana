import { MAX_VOICE_BYTES, voiceExt } from "./voice.ts";

// Вызовы Telegram Bot API для канала уведомлений (notify/telegram.ts): fetch и токен — аргументами,
// ошибки пробрасываются; токен из их текста вычищает errText / scrubToken.

const API = "https://api.telegram.org";
const ERROR_MAX = 300;

export interface TgChat {
  id: number;
  type?: string;
  title?: string;
  is_forum?: boolean;
}
export interface TgUser {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
  last_name?: string;
}
export interface TgVoice {
  file_id: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
}
export interface TgMessage {
  message_id: number;
  chat?: TgChat;
  from?: TgUser;
  message_thread_id?: number;
  is_topic_message?: boolean;
  text?: string;
  caption?: string;
  voice?: TgVoice;
  reply_to_message?: { message_id: number };
}
export interface TgCallbackQuery {
  id: string;
  from?: TgUser;
  message?: TgMessage;
  data?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  /** Правка сообщения — только для чатов проекта (мост группы, rooms/telegram-bridge.ts). */
  edited_message?: TgMessage;
  callback_query?: TgCallbackQuery;
}
/**
 * Точка расширения для чата проекта: `message` и `callback_query` из чатов, кроме чата владельца
 * (и кроме `/start` привязки уведомлений), уходят сюда, а не игнорируются.
 */
export interface TelegramRoomHook {
  onRoomUpdate(u: TgUpdate): Promise<void>;
  /** Нужен ли опрос без чата владельца: есть связанные группы или действующие коды. */
  wantsPolling?(): boolean;
}

/** Кто бот и кто владелец в Telegram. */
export interface TelegramIdentity {
  bot_id: number | null;
  bot: string | null;
  /** id владельца в Telegram — кто прислал `/start <код>` привязки уведомлений; нет — null. */
  owner_user_id: number | null;
}

export interface TgButton {
  text: string;
  callback_data: string;
}
export type Keyboard = TgButton[][];

/** Тело multipart для Bot API: файлы как есть, объекты — JSON, остальное — строкой. */
function formOf(body: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    if (v instanceof Blob) form.append(k, v, v instanceof File ? v.name : k);
    else form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  return form;
}

export class TelegramApiError extends Error {}

/** Вырезает токен бота из текста (ошибки fetch могут содержать адрес запроса). */
export function scrubToken(text: string, token?: string | null): string {
  let s = text;
  if (token) s = s.split(token).join("***");
  return s.replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, "***");
}

/** Текст ошибки без токена, не длиннее ERROR_MAX. */
export function errText(err: unknown, token: string | null): string {
  const msg = err instanceof Error ? err.message : String(err);
  const t = scrubToken(msg, token).trim();
  return t.length > ERROR_MAX ? `${t.slice(0, ERROR_MAX - 1)}…` : t;
}

export async function call<T>(
  fetchFn: typeof fetch,
  token: string,
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  // файл в теле (sendPhoto / sendDocument чата проекта) — multipart, остальные поля строками
  const multipart = Object.values(body).some((v) => v instanceof Blob);
  const res = await fetchFn(`${API}/bot${token}/${method}`, {
    method: "POST",
    ...(multipart ? { body: formOf(body) } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  let data: { ok?: boolean; result?: unknown; description?: string };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new TelegramApiError(`${method}: HTTP ${res.status}`);
  }
  if (!data.ok) throw new TelegramApiError(`${method}: ${data.description ?? `HTTP ${res.status}`}`);
  return data.result as T;
}

const NO_TOKEN = "бот Telegram не настроен: нет токена";

/** Вызов Bot API для чата проекта: нет токена — ошибка; токена в тексте ошибок нет. */
export async function callScrubbed<T>(fetchFn: typeof fetch, token: string | null, method: string, body: Record<string, unknown>): Promise<T> {
  if (!token) throw new Error(NO_TOKEN);
  try {
    return await call<T>(fetchFn, token, method, body);
  } catch (err) {
    throw new Error(errText(err, token));
  }
}

export async function sendMessage(
  fetchFn: typeof fetch,
  token: string,
  chatId: number,
  text: string,
  replyTo?: number,
  keyboard?: Keyboard,
): Promise<TgMessage> {
  return call<TgMessage>(fetchFn, token, "sendMessage", {
    chat_id: chatId,
    text,
    link_preview_options: { is_disabled: true },
    ...(replyTo !== undefined ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    ...(keyboard && keyboard.length > 0 ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
}

export async function downloadVoice(fetchFn: typeof fetch, token: string, voice: TgVoice): Promise<{ audio: Buffer; ext: string }> {
  if (voice.file_size !== undefined && voice.file_size > MAX_VOICE_BYTES) {
    throw new TelegramApiError("getFile: файл слишком большой");
  }
  const file = await call<{ file_id: string; file_path?: string; file_size?: number }>(fetchFn, token, "getFile", {
    file_id: voice.file_id,
  });
  if (!file.file_path) throw new TelegramApiError("getFile: нет file_path");
  if (file.file_size !== undefined && file.file_size > MAX_VOICE_BYTES) {
    throw new TelegramApiError("getFile: файл слишком большой");
  }
  const res = await fetchFn(`${API}/file/bot${token}/${file.file_path}`);
  if (!res.ok) throw new TelegramApiError(`download: HTTP ${res.status}`);
  const audio = Buffer.from(await res.arrayBuffer());
  return { audio, ext: voiceExt(file.file_path, voice.mime_type) };
}

/** Скачать файл по file_path из getFile, не больше maxBytes (файлы группы, rooms/telegram-media.ts). */
export async function downloadFile(fetchFn: typeof fetch, token: string | null, filePath: string, maxBytes: number): Promise<Buffer> {
  if (!token) throw new Error(NO_TOKEN);
  // file_path даёт Telegram: только обычные части пути, без выхода наверх
  if (!/^[A-Za-z0-9_\-./]{1,300}$/.test(filePath) || filePath.split("/").includes("..")) throw new Error("download: странный file_path");
  try {
    const res = await fetchFn(`${API}/file/bot${token}/${filePath}`);
    if (!res.ok) throw new TelegramApiError(`download: HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes) throw new TelegramApiError("download: файл слишком большой");
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) throw new TelegramApiError("download: файл слишком большой");
    return data;
  } catch (err) {
    throw new Error(errText(err, token));
  }
}

export async function answerCallback(fetchFn: typeof fetch, token: string, id: string, text: string): Promise<void> {
  await call(fetchFn, token, "answerCallbackQuery", { callback_query_id: id, text });
}

/** Итог нажатия дописывается в сообщение; кнопки убираются, чтобы не нажать второй раз. */
export async function markMessage(fetchFn: typeof fetch, token: string, chatId: number, msg: TgMessage, result: string): Promise<void> {
  await call(fetchFn, token, "editMessageText", {
    chat_id: chatId,
    message_id: msg.message_id,
    text: `${msg.text ?? ""}\n\n${result}`.trim(),
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [] },
  });
}
