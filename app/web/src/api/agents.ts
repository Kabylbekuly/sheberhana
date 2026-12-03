import { AgentPresetSchema, AgentSchema, CreateAgentSchema } from "@sheberhana/shared";
import type { Agent, AgentPreset, UpdateAgent } from "@sheberhana/shared";
import { enc, list, request, strings } from "./client.ts";
import type { Parser } from "./client.ts";

// --- агенты

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateAgentInput = (typeof CreateAgentSchema)["_zod"]["input"];

const arch = (archived: boolean) => (archived ? "?archived=1" : "");

/** `object` — чтобы функцию можно было отдать в `queryFn` напрямую (react-query передаёт туда контекст); архив — только при `true`. */
export const listAgents = (archived: boolean | object = false): Promise<Agent[]> =>
  request(list(AgentSchema), "GET", `/api/agents${arch(archived === true)}`);
export const getAgent = (id: number): Promise<Agent> => request(AgentSchema, "GET", `/api/agents/${id}`);
export const createAgent = (body: CreateAgentInput): Promise<Agent> => request(AgentSchema, "POST", "/api/agents", body);
export const updateAgent = (id: number, body: UpdateAgent): Promise<Agent> =>
  request(AgentSchema, "PATCH", `/api/agents/${id}`, body);
export const archiveAgent = (id: number): Promise<Agent> => request(AgentSchema, "DELETE", `/api/agents/${id}`);
export const restoreAgent = (id: number): Promise<Agent> => request(AgentSchema, "POST", `/api/agents/${id}/restore`);

/** Готовый агент в ответе сервиса: модель подобрана по каталогу (или null), `installed` — агент с таким именем уже есть. */
export type AgentPresetView = AgentPreset & { model: string | null; installed: boolean };
export type InstallAllResult = { created: Agent[]; skipped: string[] };

const AgentPresetViewParser: Parser<AgentPresetView> = {
  parse(data) {
    const base = AgentPresetSchema.parse(data);
    const r = data as { model?: unknown; installed?: unknown };
    if (r.model !== null && typeof r.model !== "string") throw new Error("model: ожидалась строка или null");
    if (typeof r.installed !== "boolean") throw new Error("installed: ожидалось true или false");
    return { ...base, model: r.model, installed: r.installed };
  },
};
const InstallAllResultParser: Parser<InstallAllResult> = {
  parse(data) {
    const r = data as { created?: unknown; skipped?: unknown };
    return { created: list(AgentSchema).parse(r.created), skipped: strings.parse(r.skipped) };
  },
};

export type BatchSkipped = { model: number; name: string; reason: string };
export type BatchAgentsResult = { created: Agent[]; skipped: BatchSkipped[] };
export type BatchAgentsInput = { role_id: number; models: number[]; instruction?: string; budget_usd?: number };

const BatchAgentsResultParser: Parser<BatchAgentsResult> = {
  parse(data) {
    const r = data as { created?: unknown; skipped?: unknown };
    if (!Array.isArray(r.skipped)) throw new Error("skipped: ожидался массив");
    const skipped = r.skipped.map((raw, i): BatchSkipped => {
      const s = raw as { model?: unknown; name?: unknown; reason?: unknown } | null;
      if (!s || typeof s.model !== "number") throw new Error(`skipped[${i}].model: ожидалось число`);
      if (typeof s.name !== "string") throw new Error(`skipped[${i}].name: ожидалась строка`);
      if (typeof s.reason !== "string") throw new Error(`skipped[${i}].reason: ожидалась строка`);
      return { model: s.model, name: s.name, reason: s.reason };
    });
    return { created: list(AgentSchema).parse(r.created), skipped };
  },
};

export const createAgentsBatch = (body: BatchAgentsInput): Promise<BatchAgentsResult> =>
  request(BatchAgentsResultParser, "POST", "/api/agents/batch", body);

export const listAgentPresets = (): Promise<AgentPresetView[]> =>
  request(list(AgentPresetViewParser), "GET", "/api/agents/presets");
export const installAgentPreset = (key: string): Promise<Agent> =>
  request(AgentSchema, "POST", `/api/agents/presets/${enc(key)}`);
export const installAllAgentPresets = (): Promise<InstallAllResult> =>
  request(InstallAllResultParser, "POST", "/api/agents/presets/install");

export const agentsKeys = {
  agents: () => ["agents"] as const,
  archivedAgents: () => ["agents", "archived"] as const,
  agent: (id: number) => ["agents", id] as const,
  agentPresets: () => ["agent-presets"] as const,
};
