import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { parseGraphQuery } from "@sheberhana/shared";
import type { KbLinks, ProjectGraphFull } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import { projectGraph } from "../kb/graph.ts";
import { taskLinks } from "../kb/links.ts";

// Граф проекта и ссылки задачи (SPR-22-SERVER-ADD_KB_LINKS).

export interface GraphDeps {
  db: DatabaseSync;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerGraph(app, { db: ctx.db });
}

export function registerGraph(app: FastifyInstance, deps: GraphDeps): void {
  const { db } = deps;

  function pid(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  // hubs (через запятую: idea, plan, milestone, file, sprint, area) и deps=1 — SPR-42; без них ответ прежний.
  app.get<{ Params: { pid: string }; Querystring: { kinds?: string; orphans?: string; hubs?: string; deps?: string } }>(
    "/api/projects/:pid/graph",
    async (req): Promise<ProjectGraphFull> => {
      const projectId = pid(req.params.pid);
      const q = parseGraphQuery(req.query ?? {});
      if ("error" in q) throw new BoardError("bad_request", q.error);
      return projectGraph(db, projectId, q);
    },
  );

  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/tasks/:id/links", async (req): Promise<KbLinks> => {
    const projectId = pid(req.params.pid);
    const t = getTask(db, projectId, req.params.id);
    if (!t) throw new BoardError("not_found", `${req.params.id} не найдена`);
    return taskLinks(db, projectId, t.id);
  });
}
