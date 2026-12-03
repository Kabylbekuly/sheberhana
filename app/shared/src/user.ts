import { z } from "zod";
import { DateTimeSecSchema } from "./run.ts";

// Люди и участники проектов (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-USERS).
// Пользователь — человек со своим входом; владелец — особая запись id = 1. Удалять людей нельзя:
// отключённый (disabled) не входит и не получает уведомлений, его история остаётся.
// Действия людей подписываются `user:<id>`, на выдаче к подписи добавляется имя.

/** id записи владельца в users (создаётся миграцией). */
export const OWNER_USER_ID = 1;
/** Имя владельца, если в настройках не задано owner_name. */
export const OWNER_DEFAULT_NAME = "Владелец";
/** Длина имени пользователя. */
export const USER_NAME_MAX = 100;

/** Подпись действия человека в журналах: `user:<id>`. */
export function userWho(id: number): string {
  return `user:${id}`;
}

/** id пользователя из подписи `user:<id>`; другая подпись — null. */
export function parseUserWho(who: string): number | null {
  const m = /^user:([1-9]\d*)$/.exec(who);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : null;
}

export const UserNameSchema = z.string().trim().min(1).max(USER_NAME_MAX);

export const UserSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  telegram_user_id: z.number().int().nullable(),
  telegram_username: z.string().nullable(),
  created: DateTimeSecSchema,
  disabled: z.boolean(),
  /** Запись владельца (id = 1): её нельзя отключить. */
  is_owner: z.boolean(),
});
export type User = z.infer<typeof UserSchema>;

/** POST /api/users. */
export const CreateUserSchema = z.strictObject({ name: UserNameSchema });
export type CreateUser = z.infer<typeof CreateUserSchema>;

/** PATCH /api/users/:id — хотя бы одно поле. */
export const PatchUserSchema = z
  .strictObject({ name: UserNameSchema.optional(), disabled: z.boolean().optional() })
  .refine((p) => p.name !== undefined || p.disabled !== undefined, { message: "нужно name или disabled" });
export type PatchUser = z.infer<typeof PatchUserSchema>;

/** Роль человека в проекте: owner — управляет проектом, member — работает, viewer — только смотрит. */
export const ProjectMemberRoleSchema = z.enum(["owner", "member", "viewer"]);
export type ProjectMemberRole = z.infer<typeof ProjectMemberRoleSchema>;

export const ProjectMemberSchema = z.object({
  user_id: z.number().int().positive(),
  name: z.string(),
  role: ProjectMemberRoleSchema,
  disabled: z.boolean(),
  added: DateTimeSecSchema,
  /** Кто добавил (id пользователя); неизвестно — null. */
  added_by: z.number().int().nullable(),
});
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

/** PUT /api/projects/:pid/members — список целиком: кого нет в списке, тот перестаёт быть участником. */
export const PutProjectMembersSchema = z.strictObject({
  members: z
    .array(z.strictObject({ user_id: z.number().int().positive(), role: ProjectMemberRoleSchema }))
    .max(500)
    .refine((list) => new Set(list.map((m) => m.user_id)).size === list.length, { message: "пользователь указан дважды" }),
});
export type PutProjectMembers = z.infer<typeof PutProjectMembersSchema>;

/** Кто действует в запросе: владелец по токену, человек, агент, владелец с телефона, MCP. */
export const ActorKindSchema = z.enum(["owner", "user", "agent", "phone", "mcp"]);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const ActorSchema = z.object({
  kind: ActorKindSchema,
  /** id пользователя: у владельца — 1, у человека — его id; у агента и MCP нет. */
  user_id: z.number().int().positive().optional(),
  name: z.string(),
});
export type Actor = z.infer<typeof ActorSchema>;
