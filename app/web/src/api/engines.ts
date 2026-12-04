import { EngineInfoSchema, EnginePingResultSchema, EngineReliabilitySchema, MemorySettingsSchema, ReliabilitySettingsSchema } from "@sheberhana/shared";
import type {
  EngineInfo,
  EnginePing,
  EnginePingResult,
  EngineReliability,
  MemorySettings,
  ReliabilitySettings,
  UpdateMemorySettings,
} from "@sheberhana/shared";
import { enc, list, obj, request } from "./client.ts";

// --- движки

export const listEngines = (): Promise<EngineInfo[]> => request(list(EngineInfoSchema), "GET", "/api/engines");
export const pingEngine = (name: string, body: EnginePing = {}): Promise<EnginePingResult> =>
  request(EnginePingResultSchema, "POST", `/api/engines/${enc(name)}/ping`, body);

// --- надёжность движков (SPR-52-SERVER-ENGINE_RELIABILITY)

/** Ответ `GET /api/engines/reliability` и `PUT …/settings`: порог с пометками и сводка по парам движок+модель. */
export interface EngineReliabilityView {
  settings: ReliabilitySettings;
  items: EngineReliability[];
}

const EngineReliabilityViewSchema = obj<EngineReliabilityView>({
  settings: ReliabilitySettingsSchema,
  items: list(EngineReliabilitySchema),
});

export const getEngineReliability = (): Promise<EngineReliabilityView> =>
  request(EngineReliabilityViewSchema, "GET", "/api/engines/reliability");
export const updateReliabilitySettings = (body: ReliabilitySettings): Promise<EngineReliabilityView> =>
  request(EngineReliabilityViewSchema, "PUT", "/api/engines/reliability/settings", body);

// --- запас памяти машины для допуска исполнителя

export const getMemorySettings = (): Promise<MemorySettings> => request(MemorySettingsSchema, "GET", "/api/engines/memory");
/** `min_free_mb: null` — вернуть запас по умолчанию для этой машины. */
export const updateMemorySettings = (body: UpdateMemorySettings): Promise<MemorySettings> =>
  request(MemorySettingsSchema, "PUT", "/api/engines/memory", body);

export const enginesKeys = {
  engines: () => ["engines"] as const,
  reliability: () => ["engines", "reliability"] as const,
  memory: () => ["engines", "memory"] as const,
};
