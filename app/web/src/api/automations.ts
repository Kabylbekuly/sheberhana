import { AutomationSchema, CreateAutomationSchema } from "@sheberhana/shared";
import type { Automation, UpdateAutomation } from "@sheberhana/shared";
import { P, list, request, requestEmpty } from "./client.ts";

// --- автоматизации

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateAutomationInput = (typeof CreateAutomationSchema)["_zod"]["input"];

export const listAutomations = (pid: number): Promise<Automation[]> =>
  request(list(AutomationSchema), "GET", `${P(pid)}/automations`);

export const createAutomation = (pid: number, body: CreateAutomationInput): Promise<Automation> =>
  request(AutomationSchema, "POST", `${P(pid)}/automations`, body);

export const updateAutomation = (pid: number, id: number, body: UpdateAutomation): Promise<Automation> =>
  request(AutomationSchema, "PATCH", `${P(pid)}/automations/${id}`, body);

export const deleteAutomation = (pid: number, id: number): Promise<void> =>
  requestEmpty("DELETE", `${P(pid)}/automations/${id}`);

export const automationsKeys = {
  automations: (pid: number) => ["automations", pid] as const,
};
