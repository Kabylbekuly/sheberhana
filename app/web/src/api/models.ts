import { CreateModelSchema, ModelSchema } from "@sheberhana/shared";
import type { Model, UpdateModel } from "@sheberhana/shared";
import { list, request } from "./client.ts";

// --- модели

/** Входной тип схемы (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type CreateModelInput = (typeof CreateModelSchema)["_zod"]["input"];

export const listModels = (): Promise<Model[]> => request(list(ModelSchema), "GET", "/api/models");
export const createModel = (body: CreateModelInput): Promise<Model> => request(ModelSchema, "POST", "/api/models", body);
export const updateModel = (id: number, body: UpdateModel): Promise<Model> =>
  request(ModelSchema, "PATCH", `/api/models/${id}`, body);

export const modelsKeys = {
  models: () => ["models"] as const,
};
