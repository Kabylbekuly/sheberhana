import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { CreateModelSchema, EngineModelsDiscoverySchema, ModelSchema, UpdateModelSchema, engineProvider } from "@sheberhana/shared";
import type { EngineModelsDiscovery } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getModel, getModelByKey, insertModel, listModels, updateModel } from "../db/agents.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { parseBody } from "./errors.ts";

function modelId(raw: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Модель ${raw} не найдена`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerModels(app, { db: ctx.db, engines: ctx.engines });
}

/** Модели из списка CLI движка, которых нет в каталоге (по провайдеру движка и id). */
async function discover(db: DatabaseSync, engine: string, adapter: EngineAdapter): Promise<EngineModelsDiscovery> {
  if (!adapter.listModels) return { engine, supported: false, total: 0, fresh: [] };
  let listed;
  try {
    listed = await adapter.listModels();
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 500) || "команда списка моделей не сработала";
    return { engine, supported: true, error, total: 0, fresh: [] };
  }
  const provider = engineProvider(engine);
  const fresh = listed
    .filter((m) => !getModelByKey(db, provider, m.model_id))
    .map((m) => ({ provider, model_id: m.model_id, name: m.name }));
  return { engine, supported: true, total: listed.length, fresh };
}

export function registerModels(app: FastifyInstance, opts: { db: DatabaseSync; engines?: Record<string, EngineAdapter> }): void {
  const { db, engines = {} } = opts;

  // Новые модели в CLI движков: сервис ничего не добавляет сам — владелец выбирает на странице «Модели»
  app.get("/api/models/discover", async () => {
    const names = Object.keys(engines).sort();
    const out = await Promise.all(names.map((name) => discover(db, name, engines[name]!)));
    return out.map((d) => EngineModelsDiscoverySchema.parse(d));
  });

  app.get("/api/models", async () => listModels(db).map((m) => ModelSchema.parse(m)));

  app.post("/api/models", async (req, reply) => {
    const data = parseBody(CreateModelSchema, req.body);
    const model = insertModel(db, data);
    reply.code(201);
    return ModelSchema.parse(model);
  });

  app.patch<{ Params: { id: string } }>("/api/models/:id", async (req) => {
    const id = modelId(req.params.id);
    if (!getModel(db, id)) throw new BoardError("not_found", `Модель ${id} не найдена`);
    const patch = parseBody(UpdateModelSchema, req.body);
    const model = updateModel(db, id, patch);
    if (!model) throw new BoardError("not_found", `Модель ${id} не найдена`);
    return ModelSchema.parse(model);
  });
}
