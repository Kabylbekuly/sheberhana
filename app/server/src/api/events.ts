import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import websocket from "@fastify/websocket";
import type { ServerEvent } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  SESSION_COOKIE,
  checkAuthCookie,
  checkAuthHeader,
  isOwnOrigin,
  isTailnetOrigin,
  localPort,
  readCookie,
} from "../token.ts";
import { nowSecond } from "../core/time.ts";
import { touchPairSession } from "../db/pair.ts";
import { pairSessionCutoff } from "./pair.ts";
import { USER_COOKIE, fromOwnPage, sessionFromCookie } from "../auth/guard.ts";
import { memberProjectIds } from "../auth/permissions.ts";

const MAX_BUFFERED = 1024 * 1024;

function checkTokenParam(given: unknown, token: string): boolean {
  if (typeof given !== "string" || !token) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * События, которые видит человек со своим входом (SPR-46-SERVER-USER_LOGIN): задачи, база знаний, чат команды —
 * и только по его проектам. Запуски, исполнители, оркестр, планы и уведомления владельца — нет (данные машины).
 */
const USER_EVENT_TYPES = new Set<ServerEvent["type"]>(["task.changed", "task.event", "kb.changed", "room.message", "room.topic", "room.typing"]);
/** Как часто перечитывать участие человека в проектах и действие его сессии, пока сокет открыт. */
const USER_RECHECK_MS = 10_000;

function eventProject(e: ServerEvent): number {
  return e.type === "run.started" || e.type === "run.finished" ? e.run.project_id : e.project_id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEvents(app, { bus: ctx.bus, token: ctx.token, db: ctx.db });
}

export interface EventsOptions {
  bus: EventBus;
  token: string;
  /** База входов с телефона (db/pair.ts); нет — кука `sheberhana_session` не принимается. */
  db?: DatabaseSync;
  /** Часы для срока входа с телефона (тесты); по умолчанию — `Date.now()`. */
  now?: () => number;
}

export function registerEvents(app: FastifyInstance, opts: EventsOptions): void {
  const now = opts.now ?? (() => Date.now());
  const db = opts.db;
  app.register(websocket);
  app.register(async (inst) => {
    inst.get("/api/events", { websocket: true }, (socket, req) => {
      const query = req.query as { token?: unknown; project?: unknown };
      const ownOrigin = isOwnOrigin(req.headers, localPort(req.socket));
      // кука сайта — только со своей страницы (Host и Origin — адрес сервиса)
      const byCookie = checkAuthCookie(req.headers.cookie, opts.token) && ownOrigin;
      // кука входа с телефона — через tailscale serve (Host *.ts.net) или со своего адреса, сессия не отозвана и не просрочена
      const byPhone = (): boolean => {
        if (!db) return false;
        const session = readCookie(req.headers.cookie, SESSION_COOKIE);
        if (!session || !(ownOrigin || isTailnetOrigin(req.headers))) return false;
        const t = now();
        return touchPairSession(db, session, nowSecond(new Date(t)), pairSessionCutoff(t)) !== undefined;
      };
      // кука входа человека — только если нет входа владельца; события — лишь его проектов (см. USER_EVENT_TYPES)
      const owner =
        checkAuthHeader(req.headers.authorization, opts.token) || checkTokenParam(query.token, opts.token) || byCookie || byPhone();
      const userSession =
        !owner && db && readCookie(req.headers.cookie, USER_COOKIE) && fromOwnPage(req)
          ? sessionFromCookie(db, req.headers.cookie, now())
          : undefined;
      if (!owner && !userSession) {
        socket.close(4401, "unauthorized");
        return;
      }
      let userProjects: Set<number> | null = userSession && db ? memberProjectIds(db, userSession.userId) : null;
      let checkedAt = now();
      /** Человек ещё вправе получать события: сессия действует; участие в проектах — свежее. */
      const userStillIn = (): boolean => {
        if (!userSession || !db) return true;
        if (now() - checkedAt < USER_RECHECK_MS) return true;
        checkedAt = now();
        if (!sessionFromCookie(db, req.headers.cookie, checkedAt)) return false;
        userProjects = memberProjectIds(db, userSession.userId);
        return true;
      };
      const projectRaw = typeof query.project === "string" && query.project !== "" ? Number(query.project) : null;
      const project = projectRaw !== null && Number.isInteger(projectRaw) ? projectRaw : null;

      const off = opts.bus.on((e) => {
        if (project !== null && eventProject(e) !== project) return;
        if (userSession) {
          if (!userStillIn()) {
            off();
            socket.close(4401, "unauthorized");
            return;
          }
          if (!USER_EVENT_TYPES.has(e.type) || !userProjects?.has(eventProject(e))) return;
        }
        if (socket.bufferedAmount > MAX_BUFFERED) {
          off();
          socket.close(1013, "slow client");
          return;
        }
        socket.send(JSON.stringify(e));
      });
      socket.on("close", off);
      socket.on("error", off);
    });
  });
}
