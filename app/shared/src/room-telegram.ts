import { z } from "zod";
import { MemberRoleSchema } from "./room.ts";
import type { MemberRole } from "./room.ts";
import { DateTimeSecSchema } from "./run.ts";

// Связь чата проекта с группой Telegram (docs/TEAM-CHAT.md, «Telegram и другие каналы»; SPR-45 этап 3).
// Группа ↔ комната — кодом `/link <код>` (10 минут, одноразовый); люди группы ↔ участники — приглашением `/join <код>`
// (24 часа, одноразовое). Токен бота в эти ответы не попадает.

const DateTimeSec = DateTimeSecSchema;

/** Срок кода связи группы, мс (как у привязки уведомлений). */
export const ROOM_LINK_TTL_MS = 10 * 60 * 1000;
/** Срок кода приглашения, мс. */
export const ROOM_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
/** Незнакомцу в связанной группе бот отвечает не чаще раза за этот срок, мс. */
export const ROOM_STRANGER_REPLY_MS = 24 * 60 * 60 * 1000;
/** Длина имени приглашённого. */
export const ROOM_INVITE_NAME_MAX = 100;

/** Роли по-русски — для ответов бота («вы в чате проекта как тестировщик»). */
export const ROOM_ROLE_TITLES: Readonly<Record<MemberRole, string>> = {
  tester: "тестировщик",
  analyst: "аналитик",
  lead: "ведущий",
  techlead: "техлид",
  dev: "разработчик",
  moderator: "модератор",
  owner: "владелец",
};

/** Код связи группы: написать в группе `command`, пока не истёк `expires`. */
export const RoomTelegramLinkCodeSchema = z.object({
  code: z.string(),
  /** Готовая команда для группы: `/link <код>`. */
  command: z.string(),
  expires: DateTimeSec,
  /** Имя бота (без @), которого добавить в группу администратором; бот не настроен — null. */
  bot: z.string().nullable(),
});
export type RoomTelegramLinkCode = z.infer<typeof RoomTelegramLinkCodeSchema>;

/** Человек из Telegram — участник комнаты. */
export const RoomTelegramMemberSchema = z.object({
  member_id: z.number().int(),
  name: z.string(),
  role: MemberRoleSchema,
  telegram_user_id: z.number().int(),
  telegram_username: z.string().nullable(),
  display_name: z.string().nullable(),
});
export type RoomTelegramMember = z.infer<typeof RoomTelegramMemberSchema>;

/** Состояние связи чата проекта с группой Telegram. */
export const RoomTelegramStatusSchema = z.object({
  /** Канал Telegram сервиса настроен (есть токен бота). */
  configured: z.boolean(),
  bot: z.string().nullable(),
  linked: z.boolean(),
  /** Название группы на момент связи. */
  title: z.string().nullable(),
  /** Группа с темами (forum). */
  is_forum: z.boolean(),
  linked_at: DateTimeSec.nullable(),
  /** Бот — администратор группы; не проверить (нет связи, нет токена, ошибка Telegram) — null. */
  bot_admin: z.boolean().nullable(),
  /** Код связи ещё действует (выдан и не использован). */
  pending_code: z.boolean(),
  /** Ошибка проверки в Telegram, без токена. */
  error: z.string().nullable(),
  members: z.array(RoomTelegramMemberSchema),
});
export type RoomTelegramStatus = z.infer<typeof RoomTelegramStatusSchema>;

/** Приглашение человека в чат проекта через Telegram: имя и роль (не owner). */
export const CreateRoomInviteSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "нужно имя")
    .max(ROOM_INVITE_NAME_MAX)
    .refine((s) => !/^(?:owner|system|agent:.*)$/i.test(s), "это имя зарезервировано"),
  role: MemberRoleSchema.exclude(["owner"]),
});
export type CreateRoomInvite = z.infer<typeof CreateRoomInviteSchema>;
export type CreateRoomInviteInput = z.input<typeof CreateRoomInviteSchema>;

export const RoomInviteSchema = z.object({
  code: z.string(),
  /** Готовая команда: `/join <код>` — в группе или боту в личку. */
  command: z.string(),
  name: z.string(),
  role: MemberRoleSchema,
  expires: DateTimeSec,
  bot: z.string().nullable(),
});
export type RoomInvite = z.infer<typeof RoomInviteSchema>;
