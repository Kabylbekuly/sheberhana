import { CreateMcpKeySchema, McpKeyCreatedSchema, McpKeySchema, McpRequestSchema } from "@sheberhana/shared";
import type { McpKey, McpKeyCreated, McpRequest, McpRequestStatus, UpdateMcpKey } from "@sheberhana/shared";
import { list, obj, request } from "./client.ts";

// --- ключи MCP и запросы внешних ИИ

/** Входной тип схемы (режим по умолчанию — ask) — то, что сайт отправляет в теле. */
export type CreateMcpKeyInput = (typeof CreateMcpKeySchema)["_zod"]["input"];

const Ok = obj<{ ok: boolean }>({ ok: { parse: (v) => v === true } });

export const listMcpKeys = (): Promise<McpKey[]> => request(list(McpKeySchema), "GET", "/api/mcp-keys");

/** Ответ несёт ключ целиком — один раз; дальше сервис его не отдаёт. */
export const createMcpKey = (body: CreateMcpKeyInput): Promise<McpKeyCreated> =>
  request(McpKeyCreatedSchema, "POST", "/api/mcp-keys", body);

export const updateMcpKey = (id: number, body: UpdateMcpKey): Promise<McpKey> =>
  request(McpKeySchema, "PATCH", `/api/mcp-keys/${id}`, body);

/** Отозвать ключ: внешний ИИ с ним больше не подключится. */
export const revokeMcpKey = async (id: number): Promise<void> => {
  await request(Ok, "DELETE", `/api/mcp-keys/${id}`);
};

export const listMcpRequests = (status?: McpRequestStatus): Promise<McpRequest[]> =>
  request(list(McpRequestSchema), "GET", `/api/mcp-requests${status ? `?status=${status}` : ""}`);

/** «Разрешить»: сервис выполняет действие; итог — в `status` (approved | failed) и `result`. */
export const approveMcpRequest = (id: number): Promise<McpRequest> =>
  request(McpRequestSchema, "POST", `/api/mcp-requests/${id}/approve`);

export const rejectMcpRequest = (id: number): Promise<McpRequest> =>
  request(McpRequestSchema, "POST", `/api/mcp-requests/${id}/reject`);

export const mcpKeys = {
  mcpKeys: () => ["mcp-keys"] as const,
};
