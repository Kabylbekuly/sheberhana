import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  AllDayListSchema,
  AllDayReportSchema,
  DayDateSchema,
  DayListQuerySchema,
  DayListSchema,
  DayReportSchema,
} from "@sheberhana/shared";
import type { Project } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowMinute } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { dayReport, listDays } from "../overview/day.ts";
import { allDayReport, listAllDays } from "../overview/day-all.ts";

export interface DaysDeps {
  db: DatabaseSync;
  /** Текущее время «YYYY-MM-DD HH:MM»; для тестов. */
  now?: () => string;
}

// как в api/tasks.ts: неизвестный или нечисловой :pid — 404
function projectOf(db: DatabaseSync, raw: string): Project {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
  if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return p;
}

function limitOf(query: unknown): number {
  const parsed = DayListQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new BoardError("bad_request", `limit: ожидается целое число от 1 до 365`);
  }
  return parsed.data.limit;
}

function dateOf(raw: string): string {
  const date = DayDateSchema.safeParse(raw);
  if (!date.success) {
    throw new BoardError("bad_request", `Неверная дата «${raw}»: ожидается существующая дата YYYY-MM-DD`);
  }
  return date.data;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerDays(app, { db: ctx.db });
}

export function registerDays(app: FastifyInstance, deps: DaysDeps): void {
  const { db } = deps;
  const now = deps.now ?? (() => nowMinute());
  const base = "/api/projects/:pid/days";

  app.get<{ Params: { pid: string }; Querystring: Record<string, unknown> }>(base, async (req) => {
    const p = projectOf(db, req.params.pid);
    return DayListSchema.parse(listDays(db, p.id, limitOf(req.query)));
  });

  app.get<{ Params: { pid: string; date: string } }>(`${base}/:date`, async (req) => {
    const p = projectOf(db, req.params.pid);
    return DayReportSchema.parse(dayReport(db, p.id, dateOf(req.params.date), now()));
  });

  // День по всем неотключённым проектам — те же проверки limit и даты, что у проектных маршрутов.
  app.get<{ Querystring: Record<string, unknown> }>("/api/days", async (req) => {
    return AllDayListSchema.parse(listAllDays(db, limitOf(req.query)));
  });

  app.get<{ Params: { date: string } }>("/api/days/:date", async (req) => {
    return AllDayReportSchema.parse(allDayReport(db, dateOf(req.params.date), now()));
  });
}
