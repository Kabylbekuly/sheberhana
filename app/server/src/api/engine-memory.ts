import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import os from "node:os";
import { UpdateMemorySettingsSchema } from "@sheberhana/shared";
import type { MemorySettings } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { autoMinFreeMb, getMinFreeSetting, setMinFreeMb } from "../db/settings.ts";
import { AGENT_MB, osProbe } from "../runner/capacity.ts";
import type { MachineProbe } from "../runner/capacity.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Запас памяти машины для допуска нового исполнителя (runner/capacity.ts): сколько памяти на машине, какой запас
// действует, какой — по умолчанию для неё. Путь под /api/engines закрыт для телефона (PHONE_READ_DENY в token.ts),
// а маршрута нет в списке людей (auth/permissions.ts) — меняет только владелец.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEngineMemory(app, { db: ctx.db, ...(ctx.machine ? { probe: ctx.machine } : {}) });
}

export function registerEngineMemory(app: FastifyInstance, opts: { db: DatabaseSync; probe?: MachineProbe }): void {
  const { db } = opts;
  const probe = opts.probe ?? osProbe;

  function view(): MemorySettings {
    const total = probe.totalBytes?.() ?? os.totalmem();
    const auto = autoMinFreeMb(total);
    const custom = getMinFreeSetting(db);
    return {
      total_bytes: Math.round(total),
      available_bytes: Math.max(0, Math.round(probe.availableBytes())),
      min_free_mb: custom ?? auto,
      auto_min_free_mb: auto,
      custom: custom !== undefined,
      agent_mb: AGENT_MB,
    };
  }

  app.get("/api/engines/memory", async () => view());

  app.put("/api/engines/memory", async (req) => {
    // проверка схемой до записи: неверное тело ничего не меняет
    const body = parseBody(UpdateMemorySettingsSchema, req.body);
    setMinFreeMb(db, body.min_free_mb);
    setAuditMeta(req, { target: "settings:min_free_mb", details: { min_free_mb: body.min_free_mb } });
    return view();
  });
}
