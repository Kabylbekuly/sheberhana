import {
  CreatePlanSchema,
  PlanApproveResultSchema,
  PlanDetailSchema,
  PlanDiscardResultSchema,
  PlanListItemSchema,
  PlanSchema,
} from "@sheberhana/shared";
import type { Plan, PlanApproveResult, PlanDetail, PlanDiscardResult, PlanListItem } from "@sheberhana/shared";
import { P, PL, list, request } from "./client.ts";

// --- планы

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreatePlanInput = (typeof CreatePlanSchema)["_zod"]["input"];
/** Тело быстрой задачи (форма `QuickTaskSchema` из shared; он не экспортируется из индекса). */
export type QuickTaskInput = { text: string; engine?: string; model?: string; parallel?: number };

export const createPlan = (pid: number, body: CreatePlanInput): Promise<Plan> =>
  request(PlanSchema, "POST", `${P(pid)}/plans`, body);
export const createQuickTask = (pid: number, body: QuickTaskInput): Promise<Plan> =>
  request(PlanSchema, "POST", `${P(pid)}/plans/quick-task`, body);
export const listPlans = (pid: number): Promise<PlanListItem[]> =>
  request(list(PlanListItemSchema), "GET", `${P(pid)}/plans`);
export const getPlan = (pid: number, id: number): Promise<PlanDetail> =>
  request(PlanDetailSchema, "GET", PL(pid, id));
export const approvePlan = (pid: number, id: number): Promise<PlanApproveResult> =>
  request(PlanApproveResultSchema, "POST", `${PL(pid, id)}/approve`, {});
export const discardPlan = (pid: number, id: number): Promise<PlanDiscardResult> =>
  request(PlanDiscardResultSchema, "POST", `${PL(pid, id)}/discard`, {});
export const stopPlan = (pid: number, id: number): Promise<Plan> =>
  request(PlanSchema, "POST", `${PL(pid, id)}/stop`, {});
/** Переименовать план (`RenamePlanSchema`): название 1–60 символов; ответ — строка списка планов. */
export const renamePlan = (pid: number, id: number, title: string): Promise<PlanListItem> =>
  request(PlanListItemSchema, "PATCH", PL(pid, id), { title });

export const plansKeys = {
  plans: (pid: number) => ["plans", pid] as const,
  plan: (pid: number, id: number) => ["plans", pid, id] as const,
};
