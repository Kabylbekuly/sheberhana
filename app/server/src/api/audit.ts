import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { AuditListQuerySchema, AuditPageSchema, AuditVerifySchema } from "@sheberhana/shared";
import {
  extractSecretsFromHeaders,
  getAuditMeta,
  isRunnerSpawnRoute,
  mapBusEventToAudit,
  resolveRouteAudit,
} from "../core/audit.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { insertAudit, listAudit, verifyAuditChain } from "../db/audit.ts";
import { whoName } from "../db/users.ts";

const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/** Запросы, пришедшие через MCP (inject из mcpApp), — для actorOf (api/users.ts). */
const MCP_REQUESTS = new WeakSet<object>();

/** Запрос пришёл через MCP (mcpApp). */
export function isMcpRequest(req: object): boolean {
  return MCP_REQUESTS.has(req);
}

interface HttpAuditContext {
  method: string;
  routeUrl: string;
  active: boolean;
}

function hasMutatingMethod(method: string | string[]): boolean {
  return Array.isArray(method) ? method.some((m) => MUTATING_METHODS.has(m.toUpperCase())) : MUTATING_METHODS.has(method.toUpperCase());
}

function isDbClosedError(err: unknown): boolean {
  return err instanceof Error && /database is not open|closed/i.test(err.message);
}

export interface AuditHooksHandle {
  /** Обёртка над Fastify для registerMcp: помечает внутренние inject-запросы как actor = "mcp". */
  mcpApp(app: FastifyInstance): FastifyInstance;
  /** Снять подписку на шину событий при остановке сервиса. */
  dispose(): void;
}

/**
 * Общие хуки аудита для Fastify и шины событий:
 * - каждый успешный POST/PATCH/PUT/DELETE по `/api/*` пишет запись в `audit_log`;
 * - вызовы через MCP (`mcpApp`) получают `actor = "mcp"`;
 * - фоновые события доски без HTTP-запроса (исполнители, автослияние, Telegram) пишутся через шину.
 */
export function registerAuditHooks(
  app: FastifyInstance,
  opts: { db: DatabaseSync; token: string; bus: EventBus },
): AuditHooksHandle {
  const { db, token, bus } = opts;
  const mcpContext = new AsyncLocalStorage<boolean>();
  const httpContext = new AsyncLocalStorage<HttpAuditContext>();
  const mcpRequests = new WeakSet<object>();
  const recorded = new WeakSet<object>();
  let disposed = false;

  app.addHook("onRoute", (routeOptions) => {
    const url = routeOptions.url;
    if (!url.startsWith("/api/") || !hasMutatingMethod(routeOptions.method)) return;
    const orig = routeOptions.handler;
    routeOptions.handler = function (this: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
      const ctx: HttpAuditContext = { method: req.method, routeUrl: url, active: true };
      return httpContext.run(ctx, () => {
        let finished = false;
        const finish = () => {
          if (!finished) {
            finished = true;
            ctx.active = false;
          }
        };
        try {
          const res = orig.call(this, req, reply);
          if (res instanceof Promise) return res.finally(finish);
          finish();
          return res;
        } catch (err) {
          finish();
          throw err;
        }
      });
    };
  });

  app.addHook("onRequest", (req, _reply, done) => {
    if (mcpContext.getStore() === true) {
      mcpRequests.add(req);
      MCP_REQUESTS.add(req);
    }
    done();
  });

  app.addHook("onSend", (req, reply, payload, done) => {
    try {
      if (
        !disposed &&
        MUTATING_METHODS.has(req.method.toUpperCase()) &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300 &&
        !recorded.has(req)
      ) {
        const path = req.url.split("?")[0] ?? "";
        if (path.startsWith("/api/")) {
          recorded.add(req);
          const routeUrl = req.routeOptions?.url ?? path;
          const secrets = extractSecretsFromHeaders(
            req.headers as Record<string, string | string[] | undefined>,
            token,
          );
          const resolved = resolveRouteAudit({
            method: req.method,
            routeUrl,
            params: (req.params ?? {}) as Record<string, string | undefined>,
            query: (req.query ?? {}) as Record<string, unknown>,
            body: req.body,
            responsePayload: payload,
            isMcp: mcpRequests.has(req),
            meta: getAuditMeta(req),
            secrets,
          });
          if (resolved) insertAudit(db, resolved);
        }
      }
    } catch (err) {
      if (!isDbClosedError(err)) {
        done(err as Error);
        return;
      }
    }
    done(null, payload);
  });

  const unsubBus = bus.on((e) => {
    if (disposed) return;
    const active = httpContext.getStore();
    if (active?.active && !isRunnerSpawnRoute(active.method, active.routeUrl)) return;
    const resolved = mapBusEventToAudit(e);
    if (!resolved) return;
    try {
      insertAudit(db, resolved);
    } catch (err) {
      if (!isDbClosedError(err)) throw err;
    }
  });

  return {
    mcpApp(target: FastifyInstance): FastifyInstance {
      return new Proxy(target, {
        get(obj, prop) {
          if (prop === "inject") {
            return (...args: unknown[]) => mcpContext.run(true, () => (obj.inject as (...a: unknown[]) => unknown)(...args));
          }
          const value = Reflect.get(obj, prop, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      });
    },
    dispose() {
      disposed = true;
      unsubBus();
    },
  };
}

/** Маршруты чтения и проверки журнала действий: GET /api/audit и GET /api/audit/verify. */
/** Подключение маршрутов из папки api/ (app.ts); хуки аудита (registerAuditHooks) app.ts ставит сам — до маршрутов. */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerAudit(app, { db: ctx.db });
}

export function registerAudit(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  app.get("/api/audit", async (req) => {
    const parsed = AuditListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      const why = parsed.error.issues
        .map((i) => `${i.path.join(".") || "запрос"}: ${i.message}`)
        .join("; ");
      throw new BoardError("bad_request", `Неверные параметры журнала действий (${why})`);
    }
    const { project, actor, limit, before } = parsed.data;
    const page = listAudit(db, {
      ...(project !== undefined ? { project_id: project } : {}),
      ...(actor !== undefined ? { actor } : {}),
      limit,
      ...(before !== undefined ? { before } : {}),
    });
    // к подписи user:<id> — имя человека (как who_name у событий задачи)
    const items = page.items.map((e) => {
      const name = whoName(db, e.actor);
      return name !== undefined ? { ...e, actor_name: name } : e;
    });
    return AuditPageSchema.parse({ ...page, items });
  });

  app.get("/api/audit/verify", async () => AuditVerifySchema.parse(verifyAuditChain(db)));
}
