import { EngineLimitsSchema, QuotaSchema } from "@sheberhana/shared";
import type { EngineLimits, Quota } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- лимиты движков и запас

export const getLimits = (): Promise<EngineLimits> => request(EngineLimitsSchema, "GET", "/api/limits");
export const updateLimits = (body: EngineLimits): Promise<EngineLimits> =>
  request(EngineLimitsSchema, "PUT", "/api/limits", body);
export const getQuota = (): Promise<Quota> => request(QuotaSchema, "GET", "/api/quota");

export const limitsKeys = {
  limits: () => ["limits"] as const,
  /** Под префиксом `dashboard`: сбрасывается теми же событиями, что и панель. */
  quota: () => ["dashboard", "quota"] as const,
};
