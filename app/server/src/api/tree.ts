import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { ProjectTreeSchema, TreeFileDetailSchema } from "@sheberhana/shared";
import type { Project, ProjectTree, TreeFileDetail } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { createTreeService } from "../core/tree.ts";
import type { GitRunner, TreeService } from "../core/tree.ts";
import { getProject } from "../db/projects.ts";
import type { ApiContext } from "./context.ts";

// Дерево файлов проекта со слоями (SPR-40-SERVER-TREE).
// Доступ с телефона (PHONE_READ_DENY в token.ts): маршруты намеренно открыты для чтения,
// как /graph и /tasks — отдают только файлы основной ветки подключённого проекта и метаданные задач,
// пути вне репозитория и с «..» отклоняются с 400.

export interface TreeDeps {
  db: DatabaseSync;
  service?: TreeService;
  runGit?: GitRunner;
  maxFiles?: number;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerTree(app, { db: ctx.db });
}

export function registerTree(app: FastifyInstance, deps: TreeDeps): void {
  const { db } = deps;
  const service =
    deps.service ??
    createTreeService({
      ...(deps.runGit ? { runGit: deps.runGit } : {}),
      ...(deps.maxFiles !== undefined ? { maxFiles: deps.maxFiles } : {}),
    });

  function mustProject(raw: string): Project {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return project;
  }

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/tree", async (req): Promise<ProjectTree> => {
    const project = mustProject(req.params.pid);
    return ProjectTreeSchema.parse(await service.getTree(db, project));
  });

  app.get<{ Params: { pid: string }; Querystring: { path?: string } }>(
    "/api/projects/:pid/tree/file",
    async (req): Promise<TreeFileDetail> => {
      const project = mustProject(req.params.pid);
      return TreeFileDetailSchema.parse(await service.getFile(db, project, req.query?.path));
    },
  );
}
