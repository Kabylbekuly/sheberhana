import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { HealthSchema } from "@sheberhana/shared";
import { schemaVersion } from "../db/index.ts";
import { siteUrlStatus } from "../overview/site-url.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerHealth(app, { db: ctx.db, version: ctx.version });
}

export interface HealthRouteOptions {
  db: DatabaseSync;
  version: string;
  /** Переопределение SHEBERHANA_SITE_URL (для тестов); по умолчанию читается process.env.SHEBERHANA_SITE_URL. */
  siteUrl?: string | null | (() => string | null | undefined);
}

export function registerHealth(app: FastifyInstance, opts: HealthRouteOptions): void {
  app.get("/api/health", async () => {
    const rawSiteUrl =
      "siteUrl" in opts
        ? typeof opts.siteUrl === "function"
          ? opts.siteUrl()
          : opts.siteUrl
        : process.env.SHEBERHANA_SITE_URL;
    return HealthSchema.parse({
      ok: true,
      service: "sheberhana",
      version: opts.version,
      uptimeSec: process.uptime(),
      db: { schemaVersion: schemaVersion(opts.db) },
      ...siteUrlStatus(rawSiteUrl),
    });
  });
}
