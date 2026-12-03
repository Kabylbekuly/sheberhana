import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AgentRatingSchema, ComplexitySchema, RateTaskSchema, RatingRowSchema, TaskRatingSchema } from "@sheberhana/shared";
import type { Complexity } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { listTaskRatings, upsertRating } from "../db/ratings.ts";
import { getTask } from "../db/tasks.ts";
import { agentRating, DEFAULT_DAYS, ratingRows } from "../ratings/compute.ts";
import type { RatingFilter } from "../ratings/compute.ts";
import { parseBody } from "./errors.ts";

type Query = { days?: string; role?: string; complexity?: string };

function filterOf(q: Query): RatingFilter {
  const f: RatingFilter = { days: DEFAULT_DAYS };
  if (q.days !== undefined && q.days !== "") {
    if (!/^\d+$/.test(q.days) || !Number.isSafeInteger(Number(q.days))) {
      throw new BoardError("bad_request", `days: ожидается целое число дней не меньше 0, а не «${q.days}»`);
    }
    f.days = Number(q.days);
  }
  if (q.role !== undefined && q.role !== "") f.role = q.role;
  if (q.complexity !== undefined && q.complexity !== "") {
    const c = ComplexitySchema.safeParse(q.complexity);
    if (!c.success) throw new BoardError("bad_request", `complexity: easy, normal или hard, а не «${q.complexity}»`);
    f.complexity = c.data as Complexity;
  }
  return f;
}

function num(raw: string, what: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `${what} ${raw} не найден`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRatings(app, { db: ctx.db });
}

export function registerRatings(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  app.get<{ Querystring: Query }>("/api/ratings", async (req) =>
    z.array(RatingRowSchema).parse(ratingRows(db, filterOf(req.query))),
  );

  app.get<{ Params: { id: string }; Querystring: Query }>("/api/ratings/agents/:id", async (req) => {
    const id = num(req.params.id, "Агент");
    const r = agentRating(db, id, filterOf(req.query));
    if (!r) throw new BoardError("not_found", `Агент ${id} не найден`);
    return AgentRatingSchema.parse(r);
  });

  type PT = { Params: { pid: string; id: string } };
  const task = (pidRaw: string, id: string) => {
    const pid = num(pidRaw, "Проект");
    if (!getProject(db, pid)) throw new BoardError("not_found", `Проект ${pidRaw} не найден`);
    const t = getTask(db, pid, id);
    if (!t) throw new BoardError("not_found", `${id} не найдена`);
    return t;
  };

  app.get<PT>("/api/projects/:pid/tasks/:id/rating", async (req) => {
    const t = task(req.params.pid, req.params.id);
    return z.array(TaskRatingSchema).parse(listTaskRatings(db, t.project_id, t.id));
  });

  // оценка владельца: только слитой задаче; повторная заменяет прежнюю
  app.post<PT>("/api/projects/:pid/tasks/:id/rating", async (req) => {
    const t = task(req.params.pid, req.params.id);
    const data = parseBody(RateTaskSchema, req.body);
    if (!t.merged) throw new BoardError("conflict", `${t.id} ещё не слита — оценить можно только слитую задачу`);
    return TaskRatingSchema.parse(
      upsertRating(db, {
        project_id: t.project_id,
        task_id: t.id,
        by_kind: "owner",
        by_name: "owner",
        stars: data.stars,
        text: data.text ?? "",
        time: nowSecond(),
      }),
    );
  });
}
