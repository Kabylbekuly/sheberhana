import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { userWho } from "@sheberhana/shared";
import type { Actor, ProjectMemberRole, User } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { actorOf } from "./users.ts";
import { clearUserCookie, requestUserId, userCookie, viaTailnet, USER_COOKIE } from "../auth/guard.ts";
import {
  createUserSession,
  listUserSessions,
  newSecret,
  redeemLoginCode,
  revokeAllUserSessions,
  revokeSessionBySecret,
  revokeUserSession,
} from "../auth/sessions.ts";
import type { UserSession } from "../auth/sessions.ts";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { insertAudit } from "../db/audit.ts";
import { listProjects } from "../db/projects.ts";
import { withTx } from "../db/tx.ts";
import { getUser } from "../db/users.ts";
import { readCookie } from "../token.ts";

// Вход людей по ссылке из Telegram (SPR-46-SERVER-USER_LOGIN): бот на `/login` в личке выдаёт ссылку
// `<сайт>/login/<код>` (rooms/telegram-login.ts); открытие ссылки — сессия в куке sheberhana_user на 30 дней.
// Здесь же выход, «кто я» и сессии людей для владельца. Проверка куки в запросах — auth/guard.ts.

/** Кто я: подпись запроса, человек (у владельца — запись id = 1) и видимые проекты с ролью. */
export interface MeView {
  actor: Actor;
  user: User | null;
  projects: { id: number; name: string; role: ProjectMemberRole }[];
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><p>${text}</p>`;

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerLogin(app, { db: ctx.db });
}

export function registerLogin(app: FastifyInstance, deps: { db: DatabaseSync; now?: () => number }): void {
  const { db } = deps;
  const now = deps.now ?? (() => Date.now());

  function requireOwner(req: FastifyRequest): void {
    const kind = actorOf(req, db).kind;
    if (kind !== "owner" && kind !== "phone") throw new BoardError("forbidden", "входами людей управляет только владелец");
  }

  function userId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getUser(db, id)) throw new BoardError("not_found", `Пользователь ${raw.slice(0, 50)} не найден`);
    return id;
  }

  // открыть ссылку: страница без токена (как /pair/<код>); HEAD не регистрируем — предпросмотр ссылки не тратит код
  app.get<{ Params: { code: string } }>("/login/:code", { exposeHeadRoute: false }, async (req, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const t = now();
    const uid = redeemLoginCode(db, req.params.code, t);
    const user = uid === null ? undefined : getUser(db, uid);
    if (!user || user.disabled) {
      return reply
        .code(403)
        .header("content-type", "text/html; charset=utf-8")
        .send(page("Ссылка не подошла", "Ссылка неверная, просрочена или уже использована. Напишите боту /login ещё раз."));
    }
    const secret = newSecret();
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    // сессия и запись в журнале — одной транзакцией: упал журнал — входа нет
    withTx(db, () => {
      const s = createUserSession(db, user.id, secret, t, ua);
      insertAudit(db, { actor: userWho(user.id), action: "user.login", target: `user:${user.id}`, project_id: null, details: { session: s.id } });
    });
    return reply.header("set-cookie", userCookie(secret, viaTailnet(req))).redirect("/", 302);
  });

  app.post("/api/logout", async (req, reply) => {
    const secret = readCookie(req.headers.cookie, USER_COOKIE);
    const revoked = requestUserId(req) !== undefined && secret !== undefined ? revokeSessionBySecret(db, secret, now()) : false;
    setAuditMeta(req, { action: "user.logout" });
    reply.header("set-cookie", clearUserCookie(viaTailnet(req)));
    return { revoked };
  });

  app.get("/api/me", async (req): Promise<MeView> => {
    const actor = actorOf(req, db);
    const uid = requestUserId(req);
    if (uid !== undefined) {
      const rows = db
        .prepare(
          `SELECT p.id, p.name, pm.role FROM project_members pm JOIN projects p ON p.id = pm.project_id
           WHERE pm.user_id = ? ORDER BY p.id`,
        )
        .all(uid) as { id: number; name: string; role: ProjectMemberRole }[];
      return { actor, user: getUser(db, uid) ?? null, projects: rows.map((r) => ({ id: Number(r.id), name: String(r.name), role: r.role })) };
    }
    const owner = actor.user_id !== undefined ? (getUser(db, actor.user_id) ?? null) : null;
    return { actor, user: owner, projects: listProjects(db).map((p) => ({ id: p.id, name: p.name, role: "owner" as const })) };
  });

  // ── сессии людей: только владелец

  app.get<{ Params: { id: string } }>("/api/users/:id/sessions", async (req): Promise<{ items: UserSession[] }> => {
    requireOwner(req);
    return { items: listUserSessions(db, userId(req.params.id), now()) };
  });

  app.delete<{ Params: { id: string; sid: string } }>("/api/users/:id/sessions/:sid", async (req) => {
    requireOwner(req);
    const id = userId(req.params.id);
    const sid = /^\d+$/.test(req.params.sid) ? Number(req.params.sid) : NaN;
    if (!Number.isSafeInteger(sid) || !revokeUserSession(db, id, sid, now())) {
      throw new BoardError("not_found", `Сессии ${req.params.sid.slice(0, 50)} у пользователя ${id} нет`);
    }
    setAuditMeta(req, { action: "user.sessions.revoke", target: `user:${id}`, details: { session: sid } });
    return { revoked: 1 };
  });

  // «выйти везде»
  app.delete<{ Params: { id: string } }>("/api/users/:id/sessions", async (req) => {
    requireOwner(req);
    const id = userId(req.params.id);
    const revoked = revokeAllUserSessions(db, id, now());
    setAuditMeta(req, { action: "user.sessions.revoke", target: `user:${id}`, details: { all: true, revoked } });
    return { revoked };
  });
}
