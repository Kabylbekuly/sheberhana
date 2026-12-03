import type { DatabaseSync } from "node:sqlite";
import { RoleSchema } from "@sheberhana/shared";
import type { CreateRole, Role, UpdateRole } from "@sheberhana/shared";
import { rethrowConflict } from "./tx.ts";

type Row = Record<string, unknown>;

function toRole(row: Row): Role {
  return RoleSchema.parse({ ...row, builtin: row.builtin === 1 });
}

export function listRoles(db: DatabaseSync): Role[] {
  return db.prepare("SELECT * FROM roles ORDER BY position, id").all().map(toRole);
}

export function getRole(db: DatabaseSync, id: number): Role | undefined {
  const row = db.prepare("SELECT * FROM roles WHERE id = ?").get(id);
  return row ? toRole(row) : undefined;
}

export function getRoleByKey(db: DatabaseSync, key: string): Role | undefined {
  const row = db.prepare("SELECT * FROM roles WHERE key = ?").get(key);
  return row ? toRole(row) : undefined;
}

export function insertRole(db: DatabaseSync, data: CreateRole): Role {
  let id: number | bigint;
  try {
    id = db
      .prepare(
        `INSERT INTO roles (key, title, rights, summary, instruction, builtin, position)
         VALUES (?, ?, ?, ?, ?, 0, (SELECT COALESCE(MAX(position), 0) + 1 FROM roles))`,
      )
      .run(data.key, data.title, data.rights, data.summary, data.instruction).lastInsertRowid;
  } catch (err) {
    rethrowConflict(err, `Роль ${data.key}`);
  }
  return toRole(db.prepare("SELECT * FROM roles WHERE id = ?").get(Number(id))!);
}

export function updateRole(db: DatabaseSync, id: number, patch: UpdateRole): Role | undefined {
  const sets: string[] = [];
  const values: (string | number)[] = [];
  for (const col of ["title", "rights", "summary", "instruction"] as const) {
    const v = patch[col];
    if (v !== undefined) {
      sets.push(`${col} = ?`);
      values.push(v);
    }
  }
  if (sets.length > 0) db.prepare(`UPDATE roles SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  return getRole(db, id);
}

export function deleteRole(db: DatabaseSync, id: number): boolean {
  return db.prepare("DELETE FROM roles WHERE id = ?").run(id).changes > 0;
}
