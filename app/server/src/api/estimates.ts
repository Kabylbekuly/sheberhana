import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { EstimatesReportSchema } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { estimatesReport } from "../planning/estimates.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEstimates(app, { db: ctx.db });
}

export function registerEstimates(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  // точность оценок lead по последним 50 закрытым задачам проекта с оценкой
  app.get<{ Params: { pid: string } }>("/api/projects/:pid/estimates", async (req) => {
    const pid = /^\d+$/.test(req.params.pid) ? Number(req.params.pid) : NaN;
    if (!Number.isSafeInteger(pid) || !getProject(db, pid)) {
      throw new BoardError("not_found", `Проект ${req.params.pid} не найден`);
    }
    return EstimatesReportSchema.parse(estimatesReport(db, pid));
  });
}
