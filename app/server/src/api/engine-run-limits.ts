import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_LIVE_WAIT_MIN, DEFAULT_RUN_MAX_MIN, DEFAULT_RUN_SILENT_MIN, UpdateRunLimitsSchema } from "@sheberhana/shared";
import type { RunLimits } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { getLiveWaitMin, getRunLimitSetting, getRunMaxMin, getRunSilentLimitMin, setRunLimit } from "../db/settings.ts";
import { machineState, osProbe } from "../runner/capacity.ts";
import type { MachineProbe } from "../runner/capacity.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Сторож запуска исполнителя (runner/run-watchdog.ts): пределы тишины и всего запуска, ожидание ответа живой сессией
// (runner/live-session.ts) и состояние машины — пока она
// перегружена, время в пределы не идёт. Путь под /api/engines закрыт для телефона (PHONE_READ_DENY в token.ts),
// а маршрута нет в списке людей (auth/permissions.ts) — меняет только владелец.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRunLimits(app, { db: ctx.db, ...(ctx.machine ? { probe: ctx.machine } : {}) });
}

export function registerRunLimits(app: FastifyInstance, opts: { db: DatabaseSync; probe?: MachineProbe }): void {
  const { db } = opts;
  const probe = opts.probe ?? osProbe;

  function view(): RunLimits {
    return {
      run_silent_min: getRunSilentLimitMin(db),
      run_max_min: getRunMaxMin(db),
      default_silent_min: DEFAULT_RUN_SILENT_MIN,
      default_max_min: DEFAULT_RUN_MAX_MIN,
      custom_silent: getRunLimitSetting(db, "run_silent_min") !== undefined,
      custom_max: getRunLimitSetting(db, "run_max_min") !== undefined,
      live_wait_min: getLiveWaitMin(db),
      default_live_wait_min: DEFAULT_LIVE_WAIT_MIN,
      custom_live_wait: getRunLimitSetting(db, "live_wait_min") !== undefined,
      machine: machineState(db, probe),
    };
  }

  app.get("/api/engines/run-limits", async () => view());

  app.put("/api/engines/run-limits", async (req) => {
    // проверка схемой до записи: неверное тело ничего не меняет
    const body = parseBody(UpdateRunLimitsSchema, req.body);
    if (body.run_silent_min !== undefined) setRunLimit(db, "run_silent_min", body.run_silent_min);
    if (body.run_max_min !== undefined) setRunLimit(db, "run_max_min", body.run_max_min);
    if (body.live_wait_min !== undefined) setRunLimit(db, "live_wait_min", body.live_wait_min);
    setAuditMeta(req, { target: "settings:run_limits", details: body });
    return view();
  });
}
