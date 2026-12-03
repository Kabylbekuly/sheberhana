import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { WatchSettingsSchema } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { getRunSilentMinutes, setRunSilentMinutes } from "../db/settings.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

export interface WatchDeps {
  db: DatabaseSync;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerWatch(app, { db: ctx.db });
}

// Доступ с телефона: GET /api/watch/settings (одно число порога) открыт намеренно;
// PUT /api/watch/settings с телефона закрыт по умолчанию (нет в PHONE_WRITE_ALLOW в token.ts).
export function registerWatch(app: FastifyInstance, deps: WatchDeps): void {
  const { db } = deps;

  app.get("/api/watch/settings", async () =>
    WatchSettingsSchema.parse({ run_silent_minutes: getRunSilentMinutes(db) }),
  );

  app.put("/api/watch/settings", async (req) => {
    const body = parseBody(WatchSettingsSchema, req.body);
    const run_silent_minutes = setRunSilentMinutes(db, body.run_silent_minutes);
    const saved = WatchSettingsSchema.parse({ run_silent_minutes });
    setAuditMeta(req, { target: "watch:settings", details: saved });
    return saved;
  });
}
