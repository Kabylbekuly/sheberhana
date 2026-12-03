import { AutopilotActionSchema, AutopilotSettingsSchema } from "@sheberhana/shared";
import type { AutopilotAction, AutopilotSettings, UpdateAutopilotSettings } from "@sheberhana/shared";
import { P, list, request } from "./client.ts";

// --- автопилот

export const getAutopilot = (pid: number): Promise<AutopilotSettings> =>
  request(AutopilotSettingsSchema, "GET", `${P(pid)}/autopilot`);

export const updateAutopilot = (pid: number, body: UpdateAutopilotSettings): Promise<AutopilotSettings> =>
  request(AutopilotSettingsSchema, "PUT", `${P(pid)}/autopilot`, body);

export const listAutopilotActions = (project?: number, limit?: number): Promise<AutopilotAction[]> => {
  const q: string[] = [];
  if (project !== undefined) q.push(`project=${project}`);
  if (limit !== undefined) q.push(`limit=${limit}`);
  return request(list(AutopilotActionSchema), "GET", `/api/autopilot/actions${q.length ? `?${q.join("&")}` : ""}`);
};

export const undoAutopilotAction = (id: number): Promise<AutopilotAction> =>
  request(AutopilotActionSchema, "POST", `/api/autopilot/actions/${id}/undo`);

export const autopilotKeys = {
  autopilot: (pid: number) => ["autopilot", pid] as const,
  autopilotActions: (project?: number) => ["autopilot", "actions", project ?? null] as const,
};
