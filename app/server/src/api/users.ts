import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { CreateUserSchema, OWNER_USER_ID, PatchUserSchema, PutProjectMembersSchema, parseUserWho } from "@sheberhana/shared";
import type { Actor } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { isMcpRequest } from "./audit.ts";
import { parseBody } from "./errors.ts";
import { PHONE_ACTOR } from "./pair.ts";
import { getAuditMeta, setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { DbError } from "../db/tx.ts";
import { createUser, getUser, listProjectMembers, listUsers, ownerName, patchUser, putProjectMembers } from "../db/users.ts";

// Люди и участники проектов (SPR-46-SERVER-USERS): управляет только владелец по токену (не телефон, не MCP,
// не человек со своим входом). Здесь же actorOf — кто действует в запросе: подпись для журналов.

/**
 * Кто действует в запросе. Вход человека (SPR-46-SERVER-USER_LOGIN) помечает запрос setAuditMeta({actor: "user:<id>"}),
 * вход с телефона — owner@phone, вызов через MCP — mcpApp; остальное — владелец по токену или куке сайта.
 */
export function actorOf(req: FastifyRequest, db: DatabaseSync): Actor {
  if (isMcpRequest(req)) return { kind: "mcp", name: "MCP" };
  const meta = getAuditMeta(req)?.actor;
  if (meta === PHONE_ACTOR) return { kind: "phone", user_id: OWNER_USER_ID, name: ownerName(db) };
  const uid = meta ? parseUserWho(meta) : null;
  if (uid !== null) return { kind: "user", user_id: uid, name: getUser(db, uid)?.name ?? `user:${uid}` };
  if (meta?.startsWith("agent:")) return { kind: "agent", name: meta.slice("agent:".length) };
  return { kind: "owner", user_id: OWNER_USER_ID, name: ownerName(db) };
}

/** Подпись действия для журналов (events.who, room_messages.author, audit_log): человек — `user:<id>`, остальные как раньше. */
export function actorWho(actor: Actor): string {
  switch (actor.kind) {
    case "user":
      return `user:${actor.user_id}`;
    case "agent":
      return `agent:${actor.name}`;
    case "phone":
      return PHONE_ACTOR;
    case "mcp":
      return "mcp";
    default:
      return "owner";
  }
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerUsers(app, { db: ctx.db });
}

export function registerUsers(app: FastifyInstance, deps: { db: DatabaseSync; now?: () => Date }): void {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());

  function requireOwner(req: FastifyRequest): void {
    if (actorOf(req, db).kind !== "owner") throw new BoardError("forbidden", "людьми и участниками проектов управляет только владелец");
  }

  function userId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getUser(db, id)) throw new BoardError("not_found", `Пользователь ${raw.slice(0, 50)} не найден`);
    return id;
  }

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw.slice(0, 50)} не найден`);
    return project.id;
  }

  app.get("/api/users", async (req) => {
    requireOwner(req);
    return listUsers(db);
  });

  app.post("/api/users", async (req, reply) => {
    requireOwner(req);
    const body = parseBody(CreateUserSchema, req.body);
    const user = createUser(db, { name: body.name, time: nowSecond(now()) });
    setAuditMeta(req, { action: "user.create", target: `user:${user.id}`, details: { name: user.name } });
    reply.code(201);
    return user;
  });

  app.patch<{ Params: { id: string } }>("/api/users/:id", async (req) => {
    requireOwner(req);
    const id = userId(req.params.id);
    const body = parseBody(PatchUserSchema, req.body);
    let user;
    try {
      user = patchUser(db, id, body);
    } catch (err) {
      if (err instanceof DbError) throw new BoardError("bad_request", err.message);
      throw err;
    }
    if (!user) throw new BoardError("not_found", `Пользователь ${id} не найден`);
    setAuditMeta(req, { action: "user.update", target: `user:${id}`, details: { fields: Object.keys(body) } });
    return user;
  });

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/members", async (req) => {
    requireOwner(req);
    return listProjectMembers(db, projectId(req.params.pid));
  });

  app.put<{ Params: { pid: string } }>("/api/projects/:pid/members", async (req) => {
    requireOwner(req);
    const pid = projectId(req.params.pid);
    const body = parseBody(PutProjectMembersSchema, req.body);
    let members;
    try {
      members = putProjectMembers(db, pid, body, { user_id: OWNER_USER_ID, time: nowSecond(now()) });
    } catch (err) {
      if (err instanceof DbError) throw new BoardError("bad_request", err.message);
      throw err;
    }
    setAuditMeta(req, {
      action: "project.members",
      target: `project:${pid}`,
      project_id: pid,
      details: { members: body.members.map((m) => `${m.user_id}:${m.role}`) },
    });
    return members;
  });
}
