import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { LaunchSchema, LaunchSettingsSchema, LaunchStateSchema, StartLaunchSchema } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { getLaunchSettings, setLaunchSettings } from "../db/launches.ts";
import type { Launcher } from "../runner/launch.ts";
import { parseBody } from "./errors.ts";

export interface LaunchDeps {
  db: DatabaseSync;
  launcher: Launcher;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerLaunch(app, { db: ctx.db, launcher: ctx.launcher });
}

export function registerLaunch(app: FastifyInstance, deps: LaunchDeps): void {
  const { db, launcher } = deps;

  app.get("/api/launch", async () => LaunchStateSchema.parse({ launch: launcher.view() }));

  app.post("/api/launch", async (req, reply) => {
    const body = parseBody(StartLaunchSchema, req.body);
    const launch = launcher.start(body);
    setAuditMeta(req, {
      target: `launch:${launch.id}`,
      details: { tasks: body.tasks.length, concurrency: launch.concurrency },
    });
    reply.code(201);
    return LaunchSchema.parse(launch);
  });

  app.post("/api/launch/stop", async (req) => {
    const stopped = await launcher.stop();
    setAuditMeta(req, { target: stopped ? `launch:${stopped.id}` : "launch" });
    return LaunchSchema.parse(stopped);
  });

  app.get("/api/launch/settings", async () => getLaunchSettings(db));

  app.put("/api/launch/settings", async (req) => {
    const body = parseBody(LaunchSettingsSchema, req.body);
    const saved = setLaunchSettings(db, body);
    setAuditMeta(req, { target: "launch:settings", details: saved });
    return saved;
  });
}
