import { AgentStatsSchema } from "@sheberhana/shared";
import type { AgentStats, UsagePeriod } from "@sheberhana/shared";
import { request } from "../../api/client.ts";

/** Сводка сессий агентов за период (`week` — по умолчанию на сервере, поэтому его не передаём). */
export function getAgentStats(period: UsagePeriod, project?: number): Promise<AgentStats> {
  const q = [period === "week" ? "" : `period=${period}`, project === undefined ? "" : `project=${project}`].filter(Boolean);
  return request(AgentStatsSchema, "GET", `/api/usage/agent-stats${q.length ? `?${q.join("&")}` : ""}`);
}
