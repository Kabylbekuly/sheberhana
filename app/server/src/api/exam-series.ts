import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ExamSeriesSchema, StartExamSeriesSchema } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import type { ExamRunner } from "../routing/exam.ts";
import { createExamSeries } from "../routing/exam-series.ts";
import type { ExamSeriesDriver } from "../routing/exam-series.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Серия экзаменов: вид работы × модель с общим потолком расхода и проверкой запаса лимита подписки.
// GET-маршруты открыты телефону намеренно, как и /exams (их нет в PHONE_READ_DENY): в ответе нет данных машины.
// Запись (старт, stop) с телефона закрыта общим правилом — её нет в списке разрешённой записи.

/** Один драйвер на ExamRunner: повторная регистрация маршрутов не заводит вторую серию рядом. */
const drivers = new WeakMap<ExamRunner, ExamSeriesDriver>();

export function seriesDriverFor(db: ApiContext["db"], exams: ExamRunner): ExamSeriesDriver {
  let d = drivers.get(exams);
  if (!d) {
    d = createExamSeries({ db, exams });
    // старт сервиса: серии, оставшиеся running, вести некому
    d.resume();
    drivers.set(exams, d);
  }
  return d;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  if (ctx.exams) registerExamSeries(app, { db: ctx.db, series: seriesDriverFor(ctx.db, ctx.exams) });
}

export function registerExamSeries(app: FastifyInstance, deps: { db: ApiContext["db"]; series: ExamSeriesDriver }): void {
  const { db, series } = deps;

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

  app.post<P>("/api/projects/:pid/exam-series", async (req, reply) => {
    const pid = projectOf(req.params.pid);
    const body = parseBody(StartExamSeriesSchema, req.body);
    const s = series.start(pid, body);
    setAuditMeta(req, {
      target: `exam-series:${s.id}`,
      details: { models: s.models, areas: s.areas, size: s.size, budget_usd: s.budget_usd },
    });
    reply.code(201);
    return ExamSeriesSchema.parse(s);
  });

  app.get<P>("/api/projects/:pid/exam-series", async (req) => z.array(ExamSeriesSchema).parse(series.list(projectOf(req.params.pid))));

  app.get<I>("/api/exam-series/:id", async (req) => {
    const s = series.view(idOf(req.params.id, "Серия"));
    if (!s) throw new BoardError("not_found", `Серия ${req.params.id} не найдена`);
    return ExamSeriesSchema.parse(s);
  });

  app.post<I>("/api/exam-series/:id/stop", async (req) => {
    const s = await series.stop(idOf(req.params.id, "Серия"));
    if (!s) throw new BoardError("not_found", `Серия ${req.params.id} не найдена`);
    setAuditMeta(req, { target: `exam-series:${s.id}` });
    return ExamSeriesSchema.parse(s);
  });
}
