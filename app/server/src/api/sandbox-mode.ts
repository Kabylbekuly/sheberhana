import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { SandboxModeViewSchema } from "@sheberhana/shared";
import type { SandboxModeState, SandboxModeView } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";
import { BoardError } from "../core/errors.ts";
import { getSandboxMode, setSandboxMode } from "../db/settings.ts";
import { claudeTokenStatus } from "../engines/claude-login.ts";
import { setSandboxModeSource } from "../engines/sandbox-strict.ts";
import { sheberhanaHome } from "../home.ts";

// Режим песочницы исполнителей и проверки (SPR-62): GET и PUT /api/sandbox-mode — только владельцу с машины.
// Телефону (owner@phone), человеку со своим входом, агенту и ключу MCP — отказ 403: режим снимает или ставит защиту
// ключей и базы от кода агентов. Маршрут закрыт намеренно, в списках телефона (token.ts) его нет.
// strict включается только при годном файле долгого токена Claude (`<SHEBERHANA_HOME>/claude-oauth-token`): без него
// строгий запуск claude отказывает — PUT отвечает 409 с причиной. GET отдаёт годность файла (claude_token), но не токен.

/** Подключение из папки api/ (app.ts): маршрут и источник режима для запусков — настройка из базы этого сервиса. */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerSandboxMode(app, { db: ctx.db });
  const off = setSandboxModeSource(() => getSandboxMode(ctx.db));
  app.addHook("onClose", async () => off());
}

/** `home` — SHEBERHANA_HOME с файлом токена; по умолчанию — из окружения сервиса на каждый запрос. */
export function registerSandboxMode(app: FastifyInstance, opts: { db: DatabaseSync; home?: string }): void {
  const { db } = opts;
  const home = () => opts.home ?? sheberhanaHome(process.env);

  function requireOwner(req: FastifyRequest): void {
    if (actorOf(req, db).kind !== "owner") throw new BoardError("forbidden", "режим песочницы меняет и смотрит только владелец с машины");
  }

  app.get("/api/sandbox-mode", async (req): Promise<SandboxModeState> => {
    requireOwner(req);
    return { mode: getSandboxMode(db), claude_token: await claudeTokenStatus(home()) };
  });

  app.put("/api/sandbox-mode", async (req): Promise<SandboxModeView> => {
    requireOwner(req);
    const { mode } = parseBody(SandboxModeViewSchema, req.body);
    if (mode === "strict") {
      const t = await claudeTokenStatus(home());
      if (!t.ok) throw new BoardError("conflict", `строгий режим не включён: нет годного долгого токена Claude — ${t.reason ?? "файл не годен"}`);
    }
    return { mode: setSandboxMode(db, mode) };
  });
}
