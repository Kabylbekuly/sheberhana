import type { DatabaseSync } from "node:sqlite";

export function withTx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

export class DbError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DbError";
    this.code = code;
  }
}

export function rethrowConflict(err: unknown, what: string): never {
  if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) {
    throw new DbError("conflict", `${what}: уже существует`);
  }
  throw err;
}
