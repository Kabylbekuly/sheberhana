import { z } from "zod";
import { ModelTierSchema } from "./agent-presets.ts";

export const ModelSchema = z.object({
  id: z.number().int(),
  provider: z.string(),
  model_id: z.string(),
  engine: z.string().optional(),
  name: z.string().optional(),
  tier: ModelTierSchema.nullable().optional(),
  connection: z.enum(["cli", "api_key"]),
  price_input: z.number().min(0),
  price_output: z.number().min(0),
  price_cache_read: z.number().min(0),
  price_cache_write: z.number().min(0),
});
export type Model = z.infer<typeof ModelSchema>;

const Price = z.number().min(0);
const ConnectionSchema = z.enum(["cli", "api_key"]);

export const CreateModelSchema = z.object({
  provider: z.string().trim().min(1),
  model_id: z.string().trim().min(1),
  engine: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  tier: ModelTierSchema.nullable().optional(),
  connection: ConnectionSchema,
  price_input: Price.default(0),
  price_output: Price.default(0),
  price_cache_read: Price.default(0),
  price_cache_write: Price.default(0),
});
export type CreateModel = z.infer<typeof CreateModelSchema>;

export const UpdateModelSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    tier: ModelTierSchema.nullable().optional(),
    connection: ConnectionSchema.optional(),
    price_input: Price.optional(),
    price_output: Price.optional(),
    price_cache_read: Price.optional(),
    price_cache_write: Price.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "нечего менять" });
export type UpdateModel = z.infer<typeof UpdateModelSchema>;

/** Модель из списка CLI движка, которой ещё нет в каталоге. */
export const DiscoveredModelSchema = z.object({
  provider: z.string(),
  model_id: z.string(),
  name: z.string(),
});
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

/**
 * GET /api/models/discover — по движку сервиса: умеет ли он показать список моделей, ошибка команды и модели CLI,
 * которых нет в каталоге (`fresh`); `total` — сколько моделей CLI показал всего.
 */
export const EngineModelsDiscoverySchema = z.object({
  engine: z.string(),
  supported: z.boolean(),
  error: z.string().optional(),
  total: z.number().int().min(0),
  fresh: z.array(DiscoveredModelSchema),
});
export type EngineModelsDiscovery = z.infer<typeof EngineModelsDiscoverySchema>;
