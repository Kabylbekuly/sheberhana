import { z } from "zod";

/** Уровень прав MCP: чтение, запись (задачи, заметки, БЗ), управление (планы, исполнители, архив, проекты). */
export const McpLevelSchema = z.enum(["read", "write", "manage"]);
export type McpLevel = z.infer<typeof McpLevelSchema>;

/** Порядок уровней: каждый следующий включает предыдущие. */
export const MCP_LEVEL_RANK: Record<McpLevel, number> = { read: 0, write: 1, manage: 2 };

/** Режим ключа: auto — вызовы выполняются сами; ask — вызовы уровня manage ждут подтверждения владельца. */
export const McpModeSchema = z.enum(["auto", "ask"]);
export type McpMode = z.infer<typeof McpModeSchema>;

const Time = z.string();

/** Ключ MCP без секрета: сам ключ виден только в ответе на создание. */
export const McpKeySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  level: McpLevelSchema,
  mode: McpModeSchema,
  created: Time,
  last_used: Time.nullable(),
});
export type McpKey = z.infer<typeof McpKeySchema>;

export const CreateMcpKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  level: McpLevelSchema,
  mode: McpModeSchema.default("ask"),
});
export type CreateMcpKey = z.infer<typeof CreateMcpKeySchema>;

export const UpdateMcpKeySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    level: McpLevelSchema.optional(),
    mode: McpModeSchema.optional(),
  })
  .strict();
export type UpdateMcpKey = z.infer<typeof UpdateMcpKeySchema>;

/** Ответ на создание: ключ целиком — один раз. */
export const McpKeyCreatedSchema = McpKeySchema.extend({ key: z.string() });
export type McpKeyCreated = z.infer<typeof McpKeyCreatedSchema>;

export const McpRequestStatusSchema = z.enum(["pending", "approved", "rejected", "failed"]);
export type McpRequestStatus = z.infer<typeof McpRequestStatusSchema>;

/** Запрос внешнего ИИ (ключ в режиме ask) на действие уровня manage. */
export const McpRequestSchema = z.object({
  id: z.number().int(),
  key_id: z.number().int().nullable(),
  key_name: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  project_id: z.number().int().nullable(),
  status: McpRequestStatusSchema,
  /** Ответ инструмента после «Разрешить» (текст) или причина сбоя. */
  result: z.string(),
  created: Time,
  decided: Time.nullable(),
});
export type McpRequest = z.infer<typeof McpRequestSchema>;
