import { ComplexityUsageSchema, UsageOverviewSchema, UsageReconcileSchema, UsageSummarySchema } from "@sheberhana/shared";
import type { ComplexityUsage, UsageCut, UsageOverview, UsagePeriod, UsageReconcile, UsageSummary } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- расход

export function getUsage(by: UsageCut, project?: number, agent?: number, period?: UsagePeriod): Promise<UsageSummary> {
  const q =
    (project === undefined ? "" : `&project=${project}`) +
    (agent === undefined ? "" : `&agent=${agent}`) +
    (period === undefined ? "" : `&period=${period}`);
  return request(UsageSummarySchema, "GET", `/api/usage?by=${by}${q}`);
}
/** Сводка «Расхода» одним ответом; period по умолчанию week. */
export function getUsageOverview(project?: number, agent?: number, period?: UsagePeriod): Promise<UsageOverview> {
  const q =
    (project === undefined ? "" : `&project=${project}`) +
    (agent === undefined ? "" : `&agent=${agent}`) +
    (period === undefined ? "" : `&period=${period}`);
  return request(UsageOverviewSchema, "GET", `/api/usage/overview${q ? `?${q.slice(1)}` : ""}`);
}
/** Расход по сложности задач. */
export const getComplexityUsage = (project?: number): Promise<ComplexityUsage> =>
  request(ComplexityUsageSchema, "GET", `/api/usage/complexity${project === undefined ? "" : `?project=${project}`}`);
/** Сохранённые итоги сверки расхода с ccusage; нет ccusage — `{ available: false }`. */
export const getUsageReconcile = (): Promise<UsageReconcile> =>
  request(UsageReconcileSchema, "GET", "/api/usage/reconcile");
/** Запустить сверку расхода с ccusage по запросу. */
export const reconcileUsage = (): Promise<UsageReconcile> =>
  request(UsageReconcileSchema, "POST", "/api/usage/reconcile");

export const usageKeys = {
  usage: (by: UsageCut, project?: number, agent?: number, period?: UsagePeriod) => {
    const base =
      agent !== undefined
        ? (["usage", by, project ?? "all", "agent", agent] as const)
        : project === undefined
          ? (["usage", by] as const)
          : (["usage", by, project] as const);
    return period === undefined ? base : ([...base, "period", period] as const);
  },
  usageOverview: (project?: number, agent?: number, period?: UsagePeriod) => {
    const base =
      agent !== undefined
        ? (["usage", "overview", project ?? "all", "agent", agent] as const)
        : project === undefined
          ? (["usage", "overview"] as const)
          : (["usage", "overview", project] as const);
    return period === undefined ? base : ([...base, "period", period] as const);
  },
  complexityUsage: (project?: number) => ["usage", "complexity", project ?? "all"] as const,
  usageReconcile: () => ["usage", "reconcile"] as const,
};
