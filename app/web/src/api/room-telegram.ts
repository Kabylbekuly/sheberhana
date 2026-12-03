/**
 * Чат проекта ↔ группа Telegram (SPR-45, docs/TEAM-CHAT.md «Telegram и другие каналы»): состояние связи,
 * код `/link`, отвязка и приглашения людей `/join`. Маршруты сервиса — `server/src/api/rooms-telegram.ts`.
 * Ключи запросов — под префиксом чата проекта (`["room", pid, …]`): `refreshRoom` сбрасывает и их.
 */
import { RoomInviteSchema, RoomTelegramLinkCodeSchema, RoomTelegramStatusSchema } from "@sheberhana/shared";
import type { CreateRoomInviteInput, RoomInvite, RoomTelegramLinkCode, RoomTelegramStatus } from "@sheberhana/shared";
import { P, request } from "./client.ts";

const T = (pid: number) => `${P(pid)}/room/telegram`;

/** Состояние связи: настроен ли бот, связана ли группа, форум ли, бот ли администратор, люди из Telegram. */
export const getRoomTelegram = (pid: number): Promise<RoomTelegramStatus> => request(RoomTelegramStatusSchema, "GET", T(pid));
/** Новый код `/link <код>` (10 минут, одноразовый; прежний перестаёт действовать). */
export const linkRoomTelegram = (pid: number): Promise<RoomTelegramLinkCode> =>
  request(RoomTelegramLinkCodeSchema, "POST", `${T(pid)}/link`);
/** Отвязать группу; ответ — состояние после отвязки. */
export const unlinkRoomTelegram = (pid: number): Promise<RoomTelegramStatus> => request(RoomTelegramStatusSchema, "DELETE", T(pid));
/** Пригласить человека: имя и роль → код `/join <код>` (24 часа, одноразовый). */
export const inviteRoomMember = (pid: number, body: CreateRoomInviteInput): Promise<RoomInvite> =>
  request(RoomInviteSchema, "POST", `${P(pid)}/room/members/invite`, body);

export const roomTelegramKeys = {
  roomTelegram: (pid: number) => ["room", pid, "telegram"] as const,
};
