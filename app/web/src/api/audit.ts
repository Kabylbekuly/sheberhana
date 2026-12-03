import { AuditPageSchema, AuditVerifySchema } from "@sheberhana/shared";
import type { AuditPage, AuditVerify } from "@sheberhana/shared";
import { enc, request } from "./client.ts";

// --- журнал действий

export interface AuditFilter {
  project?: number;
  /** `owner`, `mcp`, `system`, `agent:<имя>`, `automation:<id>`. */
  actor?: string;
}

/** Страница журнала от новых к старым; `before` — курсор `next_before` прошлой страницы. */
export const listAudit = (filter: AuditFilter = {}, before?: number, limit?: number): Promise<AuditPage> => {
  const q: string[] = [];
  if (filter.project !== undefined) q.push(`project=${filter.project}`);
  if (filter.actor) q.push(`actor=${enc(filter.actor)}`);
  if (limit !== undefined) q.push(`limit=${limit}`);
  if (before !== undefined) q.push(`before=${before}`);
  return request(AuditPageSchema, "GET", `/api/audit${q.length ? `?${q.join("&")}` : ""}`);
};

/** Проверка цепочки хешей журнала. */
export const verifyAudit = (): Promise<AuditVerify> => request(AuditVerifySchema, "GET", "/api/audit/verify");

export const auditKeys = {
  audit: (filter: AuditFilter = {}) => ["audit", filter.project ?? null, filter.actor ?? ""] as const,
  auditVerify: () => ["audit", "verify"] as const,
};
