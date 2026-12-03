import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ExamSchema, StartExamSchema } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import type { ExamRunner } from "../routing/exam.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Экзамен моделей на своих задачах: запуск по проекту, итог по задачам и сводка «модель × сложность».

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  if (ctx.exams) registerExams(app, { db: ctx.db, exams: ctx.exams });
}

export function registerExams(app: FastifyInstance, deps: { db: ApiContext["db"]; exams: ExamRunner }): void {
  const { db, exams } = deps;

  const idOf = (raw: string, what: string): number => {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw} не найден`);
    return id;
  };
  const projectOf = (raw: string): number => {
    const id = idOf(raw, "Проект");
    if (!getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  };

  type P = { Params: { pid: string } };
  type I = { Params: { id: string } };

  app.post<P>("/api/projects/:pid/exams", async (req, reply) => {
    const pid = projectOf(req.params.pid);
    const body = parseBody(StartExamSchema, req.body);
    const exam = await exams.start(pid, body);
    setAuditMeta(req, {
      target: `exam:${exam.id}`,
      details: { engine: exam.engine, model: exam.model, size: exam.size, tasks: exam.items.length },
    });
    reply.code(201);
    return ExamSchema.parse(exam);
  });

  app.get<P>("/api/projects/:pid/exams", async (req) => z.array(ExamSchema).parse(exams.list(projectOf(req.params.pid))));

  app.get<I>("/api/exams/:id", async (req) => {
    const exam = exams.view(idOf(req.params.id, "Экзамен"));
    if (!exam) throw new BoardError("not_found", `Экзамен ${req.params.id} не найден`);
    return ExamSchema.parse(exam);
  });

  app.post<I>("/api/exams/:id/stop", async (req) => {
    const exam = await exams.stop(idOf(req.params.id, "Экзамен"));
    if (!exam) throw new BoardError("not_found", `Экзамен ${req.params.id} не найден`);
    setAuditMeta(req, { target: `exam:${exam.id}` });
    return ExamSchema.parse(exam);
  });
}
