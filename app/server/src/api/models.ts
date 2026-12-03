import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { CreateModelSchema, ModelSchema, UpdateModelSchema } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getModel, insertModel, listModels, updateModel } from "../db/agents.ts";
import { parseBody } from "./errors.ts";

function modelId(raw: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Модель ${raw} не найдена`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerModels(app, { db: ctx.db });
}

export function registerModels(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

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
