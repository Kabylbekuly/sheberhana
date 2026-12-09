import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { PlanUsageSchema, PlanUsageSettingsSchema } from "@sheberhana/shared";
import type { PlanUsage } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";
import { BoardError } from "../core/errors.ts";
import { ensurePlanUsage, refreshPlanUsage } from "../quota/plan-cache.ts";
import { buildPlanUsage, setPlanThreshold } from "../quota/plan-usage.ts";

// Лимиты подписок провайдеров (строка состояния сайта, верх «Расхода»).
// GET /api/plan-usage — сводка из кэша; устарел — обновление в фоне (refreshing: true). Владельцу с машины — полностью;
// телефону, человеку со своим входом, агенту и MCP — урезанная: проценты и сброс без причин и тарифа (в причине бывает
// текст ошибки команды машины). POST /api/plan-usage/refresh — обновить сейчас и дождаться; PUT /api/plan-usage/settings —
// порог для выбора агента. Оба — только владельцу с машины.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerPlanUsage(app, { db: ctx.db });
}

/** Урезанная сводка: без причин, тарифа и времени снимка. */
export function hideMachine(u: PlanUsage): PlanUsage {
  return {
    ...u,
    providers: u.providers.map(({ reason: _r, plan: _p, ...p }) => ({ ...p, as_of: null })),
  };
}

export function registerPlanUsage(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;
  const owner = (req: FastifyRequest): boolean => actorOf(req, db).kind === "owner";
  const requireOwner = (req: FastifyRequest): void => {
    if (!owner(req)) throw new BoardError("forbidden", "лимиты подписок обновляет и настраивает только владелец с машины");
  };
  const view = (req: FastifyRequest): PlanUsage => {
    const u = buildPlanUsage(db);
    return PlanUsageSchema.parse(owner(req) ? u : hideMachine(u));
  };

  app.get("/api/plan-usage", async (req) => {
    ensurePlanUsage();
    return view(req);
  });

  app.post("/api/plan-usage/refresh", async (req) => {
    requireOwner(req);
    await refreshPlanUsage();
    return view(req);
  });

  app.put("/api/plan-usage/settings", async (req) => {
    requireOwner(req);
    const body = parseBody(PlanUsageSettingsSchema, req.body);
    setPlanThreshold(db, body.threshold_pct);
    return view(req);
  });
}
