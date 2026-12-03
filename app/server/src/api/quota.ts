import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { EngineLimitsSchema, QUOTA_ENGINES, QuotaSchema } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { buildQuota, getEngineLimits, setEngineLimits } from "../db/quota.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerQuota(app, { db: ctx.db, engines: ctx.engines });
}

export function registerQuota(
  app: FastifyInstance,
  opts: { db: DatabaseSync; engines: Record<string, EngineAdapter> },
): void {
  const { db, engines } = opts;
  const fixed: readonly string[] = QUOTA_ENGINES;

  app.get("/api/limits", async () => EngineLimitsSchema.parse(getEngineLimits(db)));

  app.put("/api/limits", async (req) => {
    const data = parseBody(EngineLimitsSchema, req.body);
    for (const name of Object.keys(data.engines)) {
      if (!fixed.includes(name) && !Object.hasOwn(engines, name)) {
        throw new BoardError("bad_request", `Движка ${name} нет в сервисе`);
      }
    }
    setEngineLimits(db, data);
    return EngineLimitsSchema.parse(getEngineLimits(db));
  });

  app.get("/api/quota", async () => QuotaSchema.parse(buildQuota(db)));
}
