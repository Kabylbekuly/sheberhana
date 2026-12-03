import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { AttentionListSchema, DashboardSchema, FeedPageSchema, FeedQuerySchema, HomeSchema } from "@sheberhana/shared";
import { listIdeas } from "./ideas.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { buildStalls, listAttention, waitingByProject } from "../overview/attention.ts";
import { listFeed } from "../overview/feed.ts";
import { buildHome } from "../overview/home.ts";
import { buildDashboard } from "../overview/projects.ts";
import { listRoomAttention, withRoomAttention } from "../rooms/attention.ts";
import type { Pool } from "../runner/pool.ts";
import { actorOf } from "./users.ts";

export interface DashboardDeps {
  db: DatabaseSync;
  pool: Pool;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerDashboard(app, { db: ctx.db, pool: ctx.pool });
}

export function registerDashboard(app: FastifyInstance, deps: DashboardDeps): void {
  const { db, pool } = deps;

  // фильтр по проекту: неизвестный номер — 404, как в api/runs.ts
  function knownProject(raw: number | string): number {
    const id = typeof raw === "number" ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  app.get("/api/dashboard", async () => {
    const runners = pool.listAll();
    // «ждёт меня» вместе с пунктами чата команды (rooms/attention.ts)
    const waiting = waitingByProject(withRoomAttention(listAttention(db, { runners }), listRoomAttention(db)));
    // listIdeas по умолчанию возвращает только неархивные идеи
    const ideas_waiting = listIdeas(db).filter((i) => i.waiting !== null).length;
    return DashboardSchema.parse({ ...buildDashboard(db, { runners, waiting }), stalls: buildStalls(db, { runners }), ideas_waiting });
  });

  app.get<{ Querystring: { project?: string } }>("/api/dashboard/home", async (req) => {
    const raw = req.query.project;
    const project = raw === undefined ? undefined : knownProject(raw);
    return HomeSchema.parse(buildHome(db, { runners: pool.listAll(), ...(project !== undefined ? { project } : {}) }));
  });

  app.get("/api/dashboard/feed", async (req) => {
    const parsed = FeedQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      const why = parsed.error.issues
        .map((i) => `${i.path.join(".") || "запрос"}: ${i.message}`)
        .join("; ");
      throw new BoardError("bad_request", `Неверные параметры ленты (${why})`);
    }
    if (parsed.data.project !== undefined) knownProject(parsed.data.project);
    return FeedPageSchema.parse(listFeed(db, parsed.data));
  });

  app.get<{ Querystring: { project?: string } }>("/api/dashboard/attention", async (req) => {
    const raw = req.query.project;
    const project = raw === undefined ? undefined : knownProject(raw);
    const only = project !== undefined ? { project } : {};
    // аргументы запросов MCP (check — команда оболочки) — только владельцу по токену или куке сайта: телефону, людям и MCP — нет
    const mcpArgs = actorOf(req, db).kind === "owner";
    return AttentionListSchema.parse(withRoomAttention(listAttention(db, { runners: pool.listAll(), mcpArgs, ...only }), listRoomAttention(db, only)));
  });
}
