import { PlanUsageSchema } from "@sheberhana/shared";
import type { PlanUsage } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- лимиты подписок провайдеров (строка состояния, верх «Расхода»)

/** Сводка из кэша сервиса; устарела — сервис обновляет её в фоне (`refreshing`). */
export const getPlanUsage = (): Promise<PlanUsage> => request(PlanUsageSchema, "GET", "/api/plan-usage");
/** Обновить лимиты сейчас (claude /usage, журналы codex) и дождаться — до ~15 секунд. */
export const refreshPlanUsage = (): Promise<PlanUsage> => request(PlanUsageSchema, "POST", "/api/plan-usage/refresh");
/** Порог лимита подписки для выбора агента, %. */
export const setPlanThreshold = (threshold_pct: number): Promise<PlanUsage> =>
  request(PlanUsageSchema, "PUT", "/api/plan-usage/settings", { threshold_pct });

export const planUsageKeys = {
  planUsage: () => ["plan-usage"] as const,
};
