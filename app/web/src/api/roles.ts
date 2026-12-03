import { CreateRoleSchema, RoleModelSchema, RoleSchema } from "@sheberhana/shared";
import type { Role, RoleModel, UpdateRole } from "@sheberhana/shared";
import { list, request } from "./client.ts";

// --- роли

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateRoleInput = (typeof CreateRoleSchema)["_zod"]["input"];

export const listRoles = (): Promise<Role[]> => request(list(RoleSchema), "GET", "/api/roles");
export const createRole = (body: CreateRoleInput): Promise<Role> => request(RoleSchema, "POST", "/api/roles", body);
export const updateRole = (id: number, body: UpdateRole): Promise<Role> =>
  request(RoleSchema, "PATCH", `/api/roles/${id}`, body);
export const deleteRole = (id: number): Promise<Role> => request(RoleSchema, "DELETE", `/api/roles/${id}`);

// --- роль → модель в чате (только Claude)

export const listRoleModels = (): Promise<RoleModel[]> =>
  request(list(RoleModelSchema), "GET", "/api/role-models");
export const setRoleModel = (key: string, model: string): Promise<RoleModel> =>
  request(RoleModelSchema, "PUT", `/api/role-models/${encodeURIComponent(key)}`, { model });

export const rolesKeys = {
  roles: () => ["roles"] as const,
  roleModels: () => ["role-models"] as const,
};
