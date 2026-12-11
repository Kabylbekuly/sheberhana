import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { ApiContext } from "./context.ts";
import { actorOf } from "./users.ts";
import { viaTailnet } from "../auth/guard.ts";

// Подсказка экрану «Вход»: готовая команда `<полный путь>/sheberhana open`. Путь машины наружу не показываем:
// только запросам владельца с этой машины; через tailnet, с телефона, от людей и MCP — null.

/** Полный путь к `bin/sheberhana` в папке app (этот файл — app/server/src/api/). */
export const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../bin/sheberhana");

export interface CliHint {
  command: string | null;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerCliHint(app, { db: ctx.db });
}

export function registerCliHint(app: FastifyInstance, deps: { db: DatabaseSync; cliPath?: string }): void {
  const cliPath = deps.cliPath ?? CLI_PATH;
  app.get("/api/cli-hint", async (req, reply): Promise<CliHint> => {
    reply.header("cache-control", "no-store");
    const local = !viaTailnet(req) && actorOf(req, deps.db).kind === "owner";
    return { command: local ? `${cliPath} open` : null };
  });
}
