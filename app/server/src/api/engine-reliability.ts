import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { ReliabilitySettingsSchema } from "@sheberhana/shared";
import type { EngineReliability, ReliabilitySettings } from "@sheberhana/shared";
import { getReliabilitySettings, setReliabilitySettings } from "../db/fallback.ts";
import { engineReliability } from "../routing/reliability.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Надёжность движков: доля сбоев по паре движок+модель и порог «ненадёжный».
// Путь под /api/engines закрыт для телефона (PHONE_READ_DENY в token.ts) — намеренно: настройки движков только с машины.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEngineReliability(app, { db: ctx.db });
}

export function registerEngineReliability(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  function view(): { settings: ReliabilitySettings; items: EngineReliability[] } {
    const settings = getReliabilitySettings(db);
    return { settings, items: engineReliability(db, settings) };
  }

  app.get("/api/engines/reliability", async () => view());

  app.put("/api/engines/reliability/settings", async (req) => {
    // проверка схемой до записи: неверное тело ничего не сохраняет
    const settings = parseBody(ReliabilitySettingsSchema, req.body);
    setReliabilitySettings(db, settings);
    return view();
  });
}
