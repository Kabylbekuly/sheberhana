/**
 * Люди (SPR-46, docs/TEAM-CHAT.md «Участники и роли», этап 4 «Команда»): кто я, пользователи, участники проектов
 * и сессии входа людей. Маршруты сервиса — `server/src/api/users.ts` и `server/src/api/login.ts`; всё, кроме
 * «кто я», — только владельцу.
 */
import { ActorSchema, ProjectMemberRoleSchema, ProjectMemberSchema, UserSchema } from "@sheberhana/shared";
import type { Actor, PatchUser, ProjectMember, ProjectMemberRole, PutProjectMembers, User } from "@sheberhana/shared";
import { P, list, obj, request } from "./client.ts";
import type { Parser } from "./client.ts";

/** Кто я: подпись запроса, запись человека (у владельца — id = 1) и видимые проекты с ролью (`GET /api/me`). */
export interface Me {
  actor: Actor;
  user: User | null;
  projects: { id: number; name: string; role: ProjectMemberRole }[];
}

/** Сессия входа человека по ссылке из Telegram. */
export interface UserSession {
  id: number;
  user_id: number;
  created: string;
  last_seen: string;
  user_agent: string;
}

const num: Parser<number> = {
  parse(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("ожидалось число");
    return v;
  },
};
const str: Parser<string> = {
  parse(v) {
    if (typeof v !== "string") throw new Error("ожидалась строка");
    return v;
  },
};

const MeSchema = obj<Me>({
  actor: ActorSchema,
  user: { parse: (v) => (v === null || v === undefined ? null : UserSchema.parse(v)) },
  projects: list(obj<Me["projects"][number]>({ id: num, name: str, role: ProjectMemberRoleSchema })),
});

const SessionSchema = obj<UserSession>({ id: num, user_id: num, created: str, last_seen: str, user_agent: str });
const SessionsSchema = obj<{ items: UserSession[] }>({ items: list(SessionSchema) });
const Revoked = obj<{ revoked: number }>({ revoked: { parse: (v) => (typeof v === "number" ? v : Number(v === true)) } });

/** Кто открыл сайт: владелец (по токену или с телефона) или человек со своим входом. */
export const getMe = (): Promise<Me> => request(MeSchema, "GET", "/api/me");

/** Владелец ли это: только ему видны «Люди» и управление входами. */
export const isOwnerActor = (me: Me | undefined): boolean => me?.actor.kind === "owner" || me?.actor.kind === "phone";

export const listUsers = (): Promise<User[]> => request(list(UserSchema), "GET", "/api/users");

/** Новый человек (без входа: Telegram привязывается по `/join`). */
export const createUser = (name: string): Promise<User> => request(UserSchema, "POST", "/api/users", { name });

/** Переименовать, отключить или включить; владельца отключить нельзя. */
export const patchUser = (id: number, body: PatchUser): Promise<User> => request(UserSchema, "PATCH", `/api/users/${id}`, body);

export const listProjectMembers = (pid: number): Promise<ProjectMember[]> =>
  request(list(ProjectMemberSchema), "GET", `${P(pid)}/members`);

/** Участники проекта целиком: кого нет в списке — перестаёт быть участником. */
export const putProjectMembers = (pid: number, body: PutProjectMembers): Promise<ProjectMember[]> =>
  request(list(ProjectMemberSchema), "PUT", `${P(pid)}/members`, body);

/** Действующие сессии человека, новые сверху. */
export const listUserSessions = async (id: number): Promise<UserSession[]> =>
  (await request(SessionsSchema, "GET", `/api/users/${id}/sessions`)).items;

/** Закрыть одну сессию. */
export const revokeUserSession = async (id: number, sid: number): Promise<void> => {
  await request(Revoked, "DELETE", `/api/users/${id}/sessions/${sid}`);
};

/** «Выйти везде»: закрыть все сессии человека; ответ — сколько закрыто. */
export const revokeAllUserSessions = async (id: number): Promise<number> =>
  (await request(Revoked, "DELETE", `/api/users/${id}/sessions`)).revoked;

export const usersKeys = {
  me: () => ["me"] as const,
  users: () => ["users"] as const,
  projectMembers: (pid: number) => ["users", "members", pid] as const,
  userSessions: (id: number) => ["users", "sessions", id] as const,
};
