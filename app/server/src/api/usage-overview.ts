import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { UsageOverviewSchema, UsagePeriodEnum } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getAgent } from "../db/agents.ts";
import { buildQuota } from "../db/quota.ts";
import { getProject } from "../db/projects.ts";
import { usageSummary } from "../db/runs.ts";
import { findCcusage } from "../quota/reconcile.ts";
import type { ApiContext } from "./context.ts";

export interface UsageOverviewDeps {
  db: DatabaseSync;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerUsageOverview(app, { db: ctx.db });
}

// Доступ с телефона: GET /api/usage/overview открыт намеренно — те же данные, что у GET /api/usage
// (расход и лимиты без данных машины), в PHONE_READ_DENY не входит.
export function registerUsageOverview(app: FastifyInstance, deps: UsageOverviewDeps): void {
  const { db } = deps;

  app.get<{ Querystring: { project?: string; agent?: string; period?: string } }>("/api/usage/overview", async (req) => {
    const period = req.query.period === undefined ? { success: true as const, data: "week" as const } : UsagePeriodEnum.safeParse(req.query.period);
    if (!period.success) {
      throw new BoardError("bad_request", `Неверное поле period — допустимо: ${UsagePeriodEnum.options.join(", ")}`);
    }
    const raw = req.query.project;
    let projectId: number | undefined;
    if (raw !== undefined) {
      const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
      projectId = id;
    }
    const rawAgent = req.query.agent;
    let agentId: number | undefined;
    if (rawAgent !== undefined) {
      agentId = /^\d+$/.test(rawAgent) ? Number(rawAgent) : NaN;
      if (!Number.isSafeInteger(agentId)) throw new BoardError("bad_request", `Неверное поле agent — нужен номер агента`);
      if (!getAgent(db, agentId)) throw new BoardError("not_found", `Агент ${rawAgent} не найден`);
    }
    // один проход по запускам: ряд по дням даёт и итоги
    const summary = usageSummary(db, "day", projectId, agentId, period.data);
    const days = summary.rows
      .map((r) => ({ day: r.key, runs: r.runs, tokens: r.tokens, cost_usd: r.cost_usd }))
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    const limits = buildQuota(db).engines.map((e) => ({
      engine: e.engine,
      used_pct: e.week.used_pct ?? null,
      left_pct: e.week.left_pct ?? null,
      resets_at: e.week.resets_at,
      source: e.week.source ?? null,
    }));
    return UsageOverviewSchema.parse({
      period: period.data,
      total: summary.total,
      failed: summary.failed,
      limits,
      days,
      reconcile_available: findCcusage(process.env.PATH) !== null,
    });
  });
}