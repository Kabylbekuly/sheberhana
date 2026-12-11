import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { UsagePeriodEnum } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { agentStats } from "../db/agent-stats.ts";
import { getProject } from "../db/projects.ts";
import type { ApiContext } from "./context.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerAgentStats(app, { db: ctx.db });
}

// Доступ с телефона: GET /api/usage/agent-stats открыт намеренно — только счётчики времени и цены по агентам и областям,
// без данных машины; в PHONE_READ_DENY не входит.
export function registerAgentStats(app: FastifyInstance, deps: { db: DatabaseSync }): void {
  const { db } = deps;
  app.get<{ Querystring: { project?: unknown; period?: unknown } }>("/api/usage/agent-stats", async (req) => {
    const rawPeriod = req.query.period;
    const period = rawPeriod === undefined ? { success: true as const, data: "week" as const } : UsagePeriodEnum.safeParse(rawPeriod);
    if (!period.success) {
      throw new BoardError("bad_request", `Неверное поле period — допустимо: ${UsagePeriodEnum.options.join(", ")}`);
    }
    const raw = req.query.project;
    let projectId: number | undefined;
    if (raw !== undefined) {
      if (typeof raw !== "string") throw new BoardError("bad_request", "Неверное поле project — нужен номер проекта");
      const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
      projectId = id;
    }
    return agentStats(db, period.data, projectId);
  });
}
