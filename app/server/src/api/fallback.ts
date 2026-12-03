import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  FallbackChainSchema,
  FallbackViewSchema,
  ProjectFallbackSchema,
  connectionAllowed,
  engineProvider,
} from "@sheberhana/shared";
import type { FallbackLink, FallbackView } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getModelByKey } from "../db/agents.ts";
import {
  effectiveFallback,
  getFallback,
  getProjectFallback,
  setFallback,
  setProjectFallback,
} from "../db/fallback.ts";
import { getProject } from "../db/projects.ts";
import type { EngineAdapter } from "../engines/types.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Запасная цепочка движков (общая и проекта): GET/PUT /api/fallback и /api/projects/:pid/fallback.
// Доступ с телефона: чтение открыто намеренно (в цепочке нет данных машины),
// запись телефону закрыта (маршрутов нет в PHONE_WRITE_ALLOW в token.ts).

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerFallback(app, { db: ctx.db, engines: ctx.engines });
}

export function registerFallback(
  app: FastifyInstance,
  opts: { db: DatabaseSync; engines: Record<string, EngineAdapter> },
): void {
  const { db, engines } = opts;

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) {
      throw new BoardError("not_found", `Проект ${raw} не найден`);
    }
    return id;
  }

  // каждое звено: движок есть в сервисе; модель (если задана) есть в каталоге для провайдера движка и подходит к движку
  function checkLinks(links: readonly FallbackLink[]): void {
    for (let i = 0; i < links.length; i++) {
      const link = links[i]!;
      const n = i + 1;
      if (!Object.hasOwn(engines, link.engine)) {
        throw new BoardError("bad_request", `звено ${n}: движка ${link.engine} нет в сервисе`);
      }
      if (link.model === undefined) continue;
      const model = getModelByKey(db, engineProvider(link.engine), link.model);
      if (!model) {
        throw new BoardError("bad_request", `звено ${n}: модели ${link.model} для движка ${link.engine} нет в каталоге`);
      }
      const deny = connectionAllowed(model.connection, link.engine, link.model);
      if (deny) throw new BoardError("bad_request", `звено ${n}: ${deny}`);
    }
  }

  function view(id: number): FallbackView {
    const global = getFallback(db);
    const project = getProjectFallback(db, id);
    const { chain: effective, from } = effectiveFallback(global, project);
    return FallbackViewSchema.parse({ project, global, effective, from });
  }

  app.get("/api/fallback", async () => FallbackChainSchema.parse(getFallback(db)));

  app.put("/api/fallback", async (req) => {
    const data = parseBody(FallbackChainSchema, req.body);
    checkLinks(data.links);
    setFallback(db, data);
    return FallbackChainSchema.parse(getFallback(db));
  });

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/fallback", async (req) => view(projectId(req.params.pid)));

  app.put<{ Params: { pid: string } }>("/api/projects/:pid/fallback", async (req) => {
    const id = projectId(req.params.pid);
    const data = parseBody(ProjectFallbackSchema, req.body);
    if (data.links !== null) checkLinks(data.links);
    setProjectFallback(db, id, data);
    return view(id);
  });
}
