import { CreateModelSchema, EngineModelsDiscoverySchema, ModelSchema } from "@sheberhana/shared";
import type { EngineModelsDiscovery, Model, UpdateModel } from "@sheberhana/shared";
import { list, request } from "./client.ts";

// --- модели

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateModelInput = (typeof CreateModelSchema)["_zod"]["input"];

export const listModels = (): Promise<Model[]> => request(list(ModelSchema), "GET", "/api/models");
export const createModel = (body: CreateModelInput): Promise<Model> => request(ModelSchema, "POST", "/api/models", body);
export const updateModel = (id: number, body: UpdateModel): Promise<Model> =>
  request(ModelSchema, "PATCH", `/api/models/${id}`, body);

/** Модели в CLI движков, которых нет в каталоге: сервис запускает команды списка, это несколько секунд. */
export const discoverModels = (): Promise<EngineModelsDiscovery[]> =>
  request(list(EngineModelsDiscoverySchema), "GET", "/api/models/discover");

export const modelsKeys = {
  models: () => ["models"] as const,
  modelsDiscover: () => ["models", "discover"] as const,
};
