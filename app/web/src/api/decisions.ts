import { DecisionSchema } from "@sheberhana/shared";
import type { CreateDecision, Decision, DecisionStatus, UpdateDecision } from "@sheberhana/shared";
import { P, enc, list, request } from "./client.ts";

// --- решения проекта (ADR)

const D = (pid: number) => `${P(pid)}/decisions`;

/** Фильтры списка: статусы (через запятую в адресе) и путь — решения, чья область его касается, и решения на весь проект. */
export interface DecisionFilters {
  status?: readonly DecisionStatus[];
  path?: string;
}

export const listDecisions = (pid: number, f: DecisionFilters = {}): Promise<Decision[]> => {
  const q: string[] = [];
  if (f.status && f.status.length > 0) q.push(`status=${f.status.join(",")}`);
  const path = f.path?.trim();
  if (path) q.push(`path=${enc(path)}`);
  return request(list(DecisionSchema), "GET", `${D(pid)}${q.length ? `?${q.join("&")}` : ""}`);
};
export const getDecision = (pid: number, num: number): Promise<Decision> =>
  request(DecisionSchema, "GET", `${D(pid)}/${num}`);
export const createDecision = (pid: number, body: CreateDecision): Promise<Decision> =>
  request(DecisionSchema, "POST", D(pid), body);
export const updateDecision = (pid: number, num: number, body: UpdateDecision): Promise<Decision> =>
  request(DecisionSchema, "PATCH", `${D(pid)}/${num}`, body);
export const acceptDecision = (pid: number, num: number): Promise<Decision> =>
  request(DecisionSchema, "POST", `${D(pid)}/${num}/accept`, {});
export const rejectDecision = (pid: number, num: number): Promise<Decision> =>
  request(DecisionSchema, "POST", `${D(pid)}/${num}/reject`, {});
/** Заменить принятое решение `num` решением `by` (новое, если оно предложено, принимается заодно). */
export const supersedeDecision = (pid: number, num: number, by: number): Promise<Decision> =>
  request(DecisionSchema, "POST", `${D(pid)}/${num}/supersede`, { by });

export const decisionsKeys = {
  decisions: (pid: number) => ["decisions", pid] as const,
  decisionList: (pid: number, f: DecisionFilters = {}) =>
    ["decisions", pid, "list", f.status ?? [], f.path ?? ""] as const,
  decision: (pid: number, num: number) => ["decisions", pid, "one", num] as const,
};
