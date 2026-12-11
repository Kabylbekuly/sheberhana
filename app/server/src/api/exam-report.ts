import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { buildModelAreaReport } from "../routing/exam-report.ts";
import type { ApiContext } from "./context.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerExamReport(app, { db: ctx.db });
}

// Доступ с телефона: GET /api/projects/:pid/exam-report открыт намеренно — только средние счётчики по областям и моделям,
// без данных машины; в PHONE_READ_DENY не входит.
export function registerExamReport(app: FastifyInstance, deps: { db: DatabaseSync }): void {
  const { db } = deps;
  app.get<{ Params: { pid: string } }>("/api/projects/:pid/exam-report", async (req) => {
    const id = /^\d+$/.test(req.params.pid) ? Number(req.params.pid) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${req.params.pid} не найден`);
    return buildModelAreaReport(db, id);
  });
}
