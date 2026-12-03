import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ROOM_INVITE_TTL_MS,
  ROOM_LINK_TTL_MS,
  ROOM_ROLE_TITLES,
  RoomInviteSchema,
  RoomTelegramLinkCodeSchema,
  RoomTelegramStatusSchema,
} from "@sheberhana/shared";
import type { CreateRoomInvite, Room, RoomInvite, RoomTelegramLinkCode, RoomTelegramStatus } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { getRoom } from "../db/rooms.ts";
import {
  acceptRoomInvite,
  createRoomInvite,
  findRoomInvite,
  findRoomLinkCode,
  getRoomTelegram,
  linkRoomTelegram,
  listRoomTelegramMembers,
  roomTelegramByChat,
  setRoomLinkCode,
} from "../db/rooms-telegram.ts";
import { DbError } from "../db/tx.ts";
import type { TelegramIdentity, TgChat, TgUser } from "../notify/telegram.ts";
import { scrubToken } from "../notify/telegram.ts";

// Связь чата проекта с группой Telegram и приглашения людей (docs/TEAM-CHAT.md, «Telegram и другие каналы»).
// Bot API — через канал уведомлений (TelegramChannel.callApi): второй getUpdates того же токена запускать нельзя.

/** Что нужно от канала Telegram: вызов Bot API и кто бот/владелец. Ошибки callApi уже без токена. */
export interface RoomTelegramApi {
  callApi<T>(method: string, body: Record<string, unknown>): Promise<T>;
  identity(): TelegramIdentity;
}

export const LINK_BAD_CODE = "Код не подошёл или устарел. Получите новый на сайте: проект → Чат → Telegram.";
export const JOIN_BAD_CODE = "Код приглашения не подошёл, устарел или уже использован. Попросите владельца выдать новый.";
export const STRANGER_REPLY = "Вас нет в чате проекта — попросите владельца добавить вас. Пока ваши сообщения в чат не попадают.";
const ERROR_MAX = 300;

const newCode = (bytes: number) => crypto.randomBytes(bytes).toString("hex");

function projectName(db: DatabaseSync, roomId: number): string {
  const room = getRoom(db, roomId);
  const project = room ? getProject(db, room.project_id) : undefined;
  return project?.name ?? room?.title ?? `комната ${roomId}`;
}

function errText(err: unknown): string {
  const t = scrubToken(err instanceof Error ? err.message : String(err)).trim();
  return t.length > ERROR_MAX ? `${t.slice(0, ERROR_MAX - 1)}…` : t;
}

/** Код связи группы: 10 минут, одноразовый; прежний код комнаты перестаёт действовать. */
export function issueLinkCode(db: DatabaseSync, room: Room, now: Date, bot: string | null): RoomTelegramLinkCode {
  const code = newCode(4);
  const expires = nowSecond(new Date(now.getTime() + ROOM_LINK_TTL_MS));
  setRoomLinkCode(db, room.id, code, expires);
  return RoomTelegramLinkCodeSchema.parse({ code, command: `/link ${code}`, expires, bot });
}

/** Приглашение человека: 24 часа, одноразовое. */
export function issueInvite(db: DatabaseSync, room: Room, input: CreateRoomInvite, now: Date, bot: string | null): RoomInvite {
  const code = newCode(5);
  const expires = nowSecond(new Date(now.getTime() + ROOM_INVITE_TTL_MS));
  createRoomInvite(db, { room_id: room.id, code, name: input.name, role: input.role, expires, time: nowSecond(now) });
  return RoomInviteSchema.parse({ code, command: `/join ${code}`, name: input.name, role: input.role, expires, bot });
}

/** Бот — администратор чата (getChatMember); id бота из состояния канала, нет — getMe. */
export async function botIsAdmin(api: RoomTelegramApi, chatId: number): Promise<boolean> {
  let botId = api.identity().bot_id;
  if (botId === null) botId = (await api.callApi<{ id: number }>("getMe", {})).id;
  const m = await api.callApi<{ status?: string }>("getChatMember", { chat_id: chatId, user_id: botId });
  return m.status === "administrator" || m.status === "creator";
}

/** Состояние связи для сайта; бот-администратор проверяется в Telegram, если группа связана и бот настроен. */
export async function roomTelegramStatus(
  db: DatabaseSync,
  room: Room,
  api: RoomTelegramApi | undefined,
  configured: boolean,
  now: Date,
): Promise<RoomTelegramStatus> {
  const ch = getRoomTelegram(db, room.id);
  const linked = ch?.chat_id !== null && ch?.chat_id !== undefined;
  let botAdmin: boolean | null = null;
  let error: string | null = null;
  if (linked && api && configured) {
    try {
      botAdmin = await botIsAdmin(api, ch.chat_id!);
    } catch (err) {
      error = errText(err);
    }
  }
  return RoomTelegramStatusSchema.parse({
    configured,
    bot: api?.identity().bot ?? null,
    linked,
    title: linked ? ch.title : null,
    is_forum: linked ? ch.is_forum : false,
    linked_at: linked ? ch.linked_at : null,
    bot_admin: botAdmin,
    pending_code: ch?.link_code !== null && ch?.link_code !== undefined && (ch.link_expires ?? "") > nowSecond(now),
    error,
    members: listRoomTelegramMembers(db, room.id),
  });
}

/**
 * `/link <код>` в группе: код комнаты действует → бот администратор → группа не связана с другой комнатой → связь.
 * Ответ — текст для группы. Неудача не гасит код (кроме связи с другой комнатой: код остаётся до срока).
 */
export async function linkGroup(db: DatabaseSync, api: RoomTelegramApi, chat: TgChat, code: string, now: Date): Promise<string> {
  const time = nowSecond(now);
  const target = findRoomLinkCode(db, code, time);
  if (!target) return LINK_BAD_CODE;
  const other = roomTelegramByChat(db, chat.id);
  if (other && other.room_id !== target.room_id) {
    return `Эта группа уже связана с чатом проекта ${projectName(db, other.room_id)}. Сначала отвяжите её там.`;
  }
  let admin: boolean;
  try {
    admin = await botIsAdmin(api, chat.id);
  } catch (err) {
    return `Не удалось проверить права бота в группе: ${errText(err)}`;
  }
  if (!admin) {
    return "Бот не администратор группы — без этого Telegram не отдаёт ему все сообщения. Сделайте бота администратором и отправьте /link с кодом ещё раз.";
  }
  let title = chat.title ?? "";
  let isForum = chat.is_forum ?? false;
  try {
    const full = await api.callApi<{ title?: string; is_forum?: boolean }>("getChat", { chat_id: chat.id });
    title = full.title ?? title;
    isForum = full.is_forum ?? false;
  } catch {
    // название и «форум ли» — из самого сообщения
  }
  try {
    linkRoomTelegram(db, { room_id: target.room_id, chat_id: chat.id, title, is_forum: isForum, time });
  } catch (err) {
    if (err instanceof DbError && err.code === "conflict") return "Эта группа уже связана с чатом другого проекта.";
    throw err;
  }
  return `Группа связана с чатом проекта ${projectName(db, target.room_id)}.`;
}

function displayName(u: TgUser): string | null {
  const s = [u.first_name, u.last_name].filter((x) => x && x.trim() !== "").join(" ").trim();
  return s === "" ? null : s;
}

/** `/join <код>` в группе или в личке: человек Telegram → участник-человек комнаты с ролью приглашения. */
export function joinRoom(db: DatabaseSync, from: TgUser, code: string, now: Date): string {
  const invite = findRoomInvite(db, code, nowSecond(now));
  if (!invite) return JOIN_BAD_CODE;
  try {
    const m = acceptRoomInvite(db, invite, { user_id: from.id, username: from.username ?? null, display_name: displayName(from) }, nowSecond(now));
    return `${m.name}, вы в чате проекта ${projectName(db, invite.room_id)} как ${ROOM_ROLE_TITLES[m.role]}.`;
  } catch (err) {
    if (err instanceof DbError && err.code === "conflict") return `Не получилось: ${err.message}.`;
    throw err;
  }
}
