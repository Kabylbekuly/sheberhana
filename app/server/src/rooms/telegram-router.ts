import type { DatabaseSync } from "node:sqlite";
import { ROOM_STRANGER_REPLY_MS } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { anyRoomTelegram, markStrangerReply, roomMemberByTelegram, roomTelegramByChat } from "../db/rooms-telegram.ts";
import type { RoomChannel } from "../db/rooms-telegram.ts";
import type { TelegramRoomHook, TgCallbackQuery, TgMessage, TgUpdate, TgUser } from "../notify/telegram.ts";
import { scrubToken } from "../notify/telegram.ts";
import { STRANGER_REPLY, joinRoom, linkGroup } from "./telegram-link.ts";
import type { RoomTelegramApi } from "./telegram-link.ts";

// Маршрутизация обновлений Telegram для чата проекта (всё, кроме чата владельца, — notify/telegram.ts передаёт сюда):
// - группа, связанная с комнатой → мост в чат проекта (rooms/telegram-bridge.ts; без него — запись в журнал);
//   `/link <код>` — в любой группе, `/join <код>` — в группе и в личке;
// - личка бота от неизвестного → только `/join <код>`;
// - остальное молча игнорируется. Незнакомцу в связанной группе — «попросите владельца добавить вас», не чаще раза в сутки.

const LINK_RE = /^\/link(?:@\w+)?(?:\s+(\S+))?\s*$/;
const JOIN_RE = /^\/join(?:@\w+)?(?:\s+(\S+))?\s*$/;

/** Сообщение группы от известного участника — сюда подключится пересылка в чат проекта. */
export type RoomMessageHandler = (room: RoomChannel, from: TgUser, msg: TgMessage) => Promise<void> | void;

export interface RoomTelegramRouterDeps {
  db: DatabaseSync;
  api: RoomTelegramApi;
  now?: () => Date;
  /** Журнал сервиса; текст проходит scrubToken. */
  log?: (msg: string) => void;
  /** Сообщение известного участника в связанной группе; нет — запись «сообщение получено» в журнал. */
  onMessage?: RoomMessageHandler;
  /** Правка сообщения известным участником в связанной группе (мост, rooms/telegram-bridge.ts). */
  onEdited?: RoomMessageHandler;
  /** Нажатие кнопки в связанной группе (rooms/telegram-buttons.ts); права проверяет обработчик, незнакомцу — «нет прав». */
  onCallback?: (room: RoomChannel, cb: TgCallbackQuery) => Promise<void> | void;
}

export function createRoomTelegramRouter(deps: RoomTelegramRouterDeps): TelegramRoomHook {
  const { db, api } = deps;
  const now = deps.now ?? (() => new Date());
  const log = (m: string) => deps.log?.(scrubToken(`telegram/чат проекта: ${m}`));

  async function reply(msg: TgMessage, text: string): Promise<void> {
    try {
      await api.callApi("sendMessage", {
        chat_id: msg.chat!.id,
        text,
        link_preview_options: { is_disabled: true },
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      });
    } catch (err) {
      log(`ответ не отправлен: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const isPrivate = (msg: TgMessage) => msg.chat!.type === "private" || (msg.chat!.type === undefined && msg.chat!.id > 0);

  async function onMessage(msg: TgMessage): Promise<void> {
    const from = msg.from;
    if (!msg.chat || !from || from.is_bot) return;
    const text = (msg.text ?? "").trim();
    const join = JOIN_RE.exec(text);
    if (join) {
      await reply(msg, join[1] ? joinRoom(db, from, join[1], now()) : "Нужен код приглашения: /join <код>.");
      return;
    }
    // личка: только /join
    if (isPrivate(msg)) return;
    const link = LINK_RE.exec(text);
    if (link) {
      await reply(msg, link[1] ? await linkGroup(db, api, msg.chat, link[1], now()) : "Нужен код: /link <код> — его выдаёт сайт, проект → Чат → Telegram.");
      return;
    }
    const room = roomTelegramByChat(db, msg.chat.id);
    if (!room) return;
    const known = api.identity().owner_user_id === from.id || roomMemberByTelegram(db, room.room_id, from.id) !== undefined;
    if (known) {
      if (deps.onMessage) await deps.onMessage(room, from, msg);
      else log(`сообщение получено: комната ${room.room_id}, сообщение ${msg.message_id}`);
      return;
    }
    const t = now();
    if (markStrangerReply(db, room.room_id, from.id, nowSecond(t), nowSecond(new Date(t.getTime() - ROOM_STRANGER_REPLY_MS)))) {
      await reply(msg, STRANGER_REPLY);
    }
  }

  /** Правка в связанной группе: только от известных участников, незнакомцам не отвечаем. */
  async function onEdited(msg: TgMessage): Promise<void> {
    const from = msg.from;
    if (!msg.chat || !from || from.is_bot || !deps.onEdited) return;
    const room = roomTelegramByChat(db, msg.chat.id);
    if (!room) return;
    if (api.identity().owner_user_id === from.id || roomMemberByTelegram(db, room.room_id, from.id) !== undefined) await deps.onEdited(room, from, msg);
  }

  return {
    async onRoomUpdate(u: TgUpdate): Promise<void> {
      if (u.message) {
        await onMessage(u.message);
        return;
      }
      if (u.edited_message) {
        await onEdited(u.edited_message);
        return;
      }
      const cb = u.callback_query;
      const chat = cb?.message?.chat;
      if (!cb || !chat) return;
      const room = roomTelegramByChat(db, chat.id);
      if (!room) return;
      if (deps.onCallback) await deps.onCallback(room, cb);
      else log(`нажатие кнопки получено: комната ${room.room_id}`);
    },
    wantsPolling: () => anyRoomTelegram(db, nowSecond(now())),
  };
}
