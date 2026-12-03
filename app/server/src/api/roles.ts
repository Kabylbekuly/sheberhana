import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { CreateRoleSchema, RoleSchema, UpdateRoleSchema } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { deleteRole, getRole, insertRole, updateRole } from "../db/roles.ts";
import { listRoles } from "../db/roles.ts";
import { parseBody } from "./errors.ts";

function roleId(raw: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Роль ${raw} не найдена`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoles(app, { db: ctx.db });
}

export function registerRoles(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  app.get("/api/roles", async () => listRoles(db).map((r) => RoleSchema.parse(r)));

  app.post("/api/roles", async (req, reply) => {
    const data = parseBody(CreateRoleSchema, req.body);
    const role = insertRole(db, data);
    reply.code(201);
    return RoleSchema.parse(role);
  });

  app.patch<{ Params: { id: string } }>("/api/roles/:id", async (req) => {
    const id = roleId(req.params.id);
    const current = getRole(db, id);
    if (!current) throw new BoardError("not_found", `Роль ${id} не найдена`);
    const patch = parseBody(UpdateRoleSchema, req.body);
    if (current.builtin && patch.rights !== undefined && patch.rights !== current.rights) {
      throw new BoardError(
        "conflict",
        `У встроенной роли «${current.title}» нельзя менять права; можно править название, описание и инструкцию`,
      );
    }
    const role = updateRole(db, id, patch);
    if (!role) throw new BoardError("not_found", `Роль ${id} не найдена`);
    return RoleSchema.parse(role);
  });

  app.delete<{ Params: { id: string } }>("/api/roles/:id", async (req, reply) => {
    const id = roleId(req.params.id);
    const current = getRole(db, id);
    if (!current) throw new BoardError("not_found", `Роль ${id} не найдена`);
    if (current.builtin) {
      throw new BoardError(
        "conflict",
        `Роль «${current.title}» входит в набор по умолчанию, её нельзя удалить; можно поправить название, описание и инструкцию`,
      );
    }
    deleteRole(db, id);
    reply.code(204);
  });
}
