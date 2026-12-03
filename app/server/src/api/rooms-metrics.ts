import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { RoomMetricsQuerySchema } from "@sheberhana/shared";
import type { RoomMetrics } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { actorOf } from "./users.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom } from "../db/rooms.ts";
import { DbError } from "../db/tx.ts";
import { getUser, listProjectMembers } from "../db/users.ts";
import { roomMetrics } from "../rooms/metrics.ts";
import type { MetricsOptions } from "../rooms/metrics.ts";
import { roomMetricsCsv } from "../rooms/metrics-csv.ts";

// Метрики чата команды (SPR-47-SERVER-ROOM_METRICS): GET /api/projects/:pid/room/metrics?from=&to= и …/metrics.csv.
// Видят владелец (токен, кука сайта, телефон, MCP) и участники проекта; цену (доллары) — только владелец сервиса
// или владелец проекта, остальным поля цены — null, а в CSV колонка цены пустая. Чужому — 404, как будто проекта нет.

type PP = { Params: { pid: string }; Querystring: Record<string, string | undefined> };

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoomMetrics(app, { db: ctx.db });
}

export function registerRoomMetrics(app: FastifyInstance, deps: { db: DatabaseSync; now?: () => Date }): void {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());

  /** Проект, комната и право видеть цену; чужому (не участнику, отключённому) — 404. */
  function access(req: FastifyRequest, raw: string): { room: { id: number; project_id: number }; withCost: boolean } {
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(pid) ? getProject(db, pid) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    const actor = actorOf(req, db);
    let withCost = actor.kind === "owner" || actor.kind === "phone" || actor.kind === "mcp";
    if (actor.kind === "user") {
      const uid = actor.user_id ?? -1;
      const member = listProjectMembers(db, project.id).find((m) => m.user_id === uid && !m.disabled);
      if (!member || getUser(db, uid)?.disabled) throw new BoardError("not_found", `Проект ${raw} не найден`);
      withCost = member.role === "owner";
    }
    return { room: ensureProjectRoom(db, project.id, project.name, nowSecond(now())), withCost };
  }

  function options(req: FastifyRequest<PP>, withCost: boolean): MetricsOptions {
    const q = parseBody(RoomMetricsQuerySchema, { from: req.query.from || undefined, to: req.query.to || undefined });
    return { query: q, now: now(), withCost };
  }

  function fromDb<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof DbError) throw new BoardError(err.code === "not_found" ? "not_found" : "bad_request", err.message);
      throw err;
    }
  }

  app.get<PP>("/api/projects/:pid/room/metrics", async (req): Promise<RoomMetrics> => {
    const a = access(req, req.params.pid);
    return fromDb(() => roomMetrics(db, a.room, options(req, a.withCost)));
  });

  app.get<PP>("/api/projects/:pid/room/metrics.csv", async (req, reply) => {
    const a = access(req, req.params.pid);
    const csv = fromDb(() => roomMetricsCsv(db, a.room, options(req, a.withCost)));
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="room-${a.room.project_id}-metrics.csv"`);
    return csv;
  });
}
