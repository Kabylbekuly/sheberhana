import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { userWho } from "@sheberhana/shared";
import type { ApiError } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { nowSecond } from "../core/time.ts";
import { isOwnOrigin, isTailnetOrigin, localPort, readCookie } from "../token.ts";
import { memberProjectIds, userAccess } from "./permissions.ts";
import { USER_SESSION_TTL_MS, revokeAllUserSessions, touchUserSession } from "./sessions.ts";

// Проверка входа человека в запросе (SPR-46-SERVER-USER_LOGIN): кука sheberhana_user → сессия → права по списку
// auth/permissions.ts. token.ts (защищённый файл) не меняется: своя кука и свои функции — здесь.

/** Кука сессии человека; отдельная от куки сайта владельца (sheberhana_token) и входа с телефона (sheberhana_session). */
export const USER_COOKIE = "sheberhana_user";
const MAX_AGE_SEC = USER_SESSION_TTL_MS / 1000;
/** Куку с новым сроком отдаём не чаще раза в сутки — срок в базе продлевается при каждом запросе. */
const COOKIE_REFRESH_MS = 24 * 3600 * 1000;

/** Кука сессии; Secure — когда вход идёт через tailscale serve (https), на 127.0.0.1 по http — без него. */
export function userCookie(secret: string, secure: boolean): string {
  return `${USER_COOKIE}=${secret}; Max-Age=${MAX_AGE_SEC};${secure ? " Secure;" : ""} HttpOnly; SameSite=Strict; Path=/`;
}

export function clearUserCookie(secure: boolean): string {
  return `${USER_COOKIE}=; Max-Age=0;${secure ? " Secure;" : ""} HttpOnly; SameSite=Strict; Path=/`;
}

/** Запрос пришёл через tailscale serve (Host *.ts.net) — куке нужен Secure. */
export function viaTailnet(req: FastifyRequest): boolean {
  return isTailnetOrigin(req.headers);
}

/** Со своей страницы: адрес сервиса или tailnet (Host и Origin, против DNS rebinding и чужих страниц). */
export function fromOwnPage(req: FastifyRequest): boolean {
  return isOwnOrigin(req.headers, localPort(req.socket)) || isTailnetOrigin(req.headers);
}

const requestUser = new WeakMap<object, number>();

/** id человека, вошедшего по своей куке; владелец, телефон, MCP — undefined. */
export function requestUserId(req: object): number | undefined {
  return requestUser.get(req);
}

export interface UserAuthDeps {
  db: DatabaseSync;
  now: () => number;
}

/** Секрет из куки и действующая сессия по нему; нет куки или сессия не действует — undefined. */
export function sessionFromCookie(
  db: DatabaseSync,
  cookieHeader: string | undefined,
  nowMs: number,
): { userId: number; secret: string; previousSeen: string } | undefined {
  const secret = readCookie(cookieHeader, USER_COOKIE);
  if (!secret) return undefined;
  const touched = touchUserSession(db, secret, nowMs);
  return touched ? { userId: touched.session.user_id, secret, previousSeen: touched.previous_seen } : undefined;
}

function deny(reply: FastifyReply, status: 401 | 403 | 404, error: ApiError["error"], message: string) {
  const body: ApiError = { error, message };
  return reply.code(status).send(body);
}

/**
 * Вход человека для onRequest (api/app.ts), после проверок владельца:
 * - нет куки sheberhana_user — `none` (дальше обычный 401);
 * - кука не со своей страницы, сессия истекла/отозвана/человек отключён, маршрут не разрешён — ответ отправлен, `denied`;
 * - иначе запрос помечен `user:<id>` (журнал, actorOf) — `allowed`.
 */
export function authenticateUser(req: FastifyRequest, reply: FastifyReply, deps: UserAuthDeps): "none" | "allowed" | "denied" {
  const path = req.url.split("?")[0]!;
  if (!(path === "/api" || path.startsWith("/api/"))) return "none";
  if (readCookie(req.headers.cookie, USER_COOKIE) === undefined) return "none";
  if (!fromOwnPage(req)) {
    deny(reply, 403, "forbidden", "запрос не со страницы sheberhana");
    return "denied";
  }
  const t = deps.now();
  const found = sessionFromCookie(deps.db, req.headers.cookie, t);
  if (!found) {
    reply.header("set-cookie", clearUserCookie(viaTailnet(req)));
    deny(reply, 401, "unauthorized", "вход истёк или отозван: попросите новую ссылку у бота командой /login");
    return "denied";
  }
  const access = userAccess(deps.db, found.userId, req.method, req.routeOptions?.url, req.params);
  if (!access.ok) {
    deny(reply, access.status, access.status === 404 ? "not_found" : "forbidden", access.message);
    return "denied";
  }
  requestUser.set(req, found.userId);
  setAuditMeta(req, { actor: userWho(found.userId) });
  if (found.previousSeen < nowSecond(new Date(t - COOKIE_REFRESH_MS))) {
    reply.header("set-cookie", userCookie(found.secret, viaTailnet(req)));
  }
  return "allowed";
}

// Поля проекта, по которым видно машину владельца (пути, команды проверки и сборки): человеку не отдаются.
const MACHINE_FIELDS: Record<string, unknown> = { path: "/", check: "", setup: "" };
const MACHINE_OPTIONAL = ["check_fast", "merge_check", "clone_paths", "commands"];

/** Проект без данных машины — для человека. */
export function redactProject(p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...p, ...MACHINE_FIELDS };
  for (const k of MACHINE_OPTIONAL) {
    if (!(k in out)) continue;
    if (k === "check_fast" || k === "merge_check") out[k] = "";
    else if (k === "commands") out[k] = [];
    else delete out[k];
  }
  return out;
}

function reshape(payload: unknown, fn: (v: unknown) => unknown): unknown {
  if (typeof payload !== "string") return payload;
  try {
    return JSON.stringify(fn(JSON.parse(payload)));
  } catch {
    return payload;
  }
}

const ROUTES = new WeakMap<FastifyInstance, { method: string; url: string }[]>();

/** Все маршруты приложения (метод, шаблон), зарегистрированные после registerUserGuard: для проверки списка прав. */
export function registeredRoutes(app: FastifyInstance): { method: string; url: string }[] {
  return [...(ROUTES.get(app) ?? [])];
}

/**
 * Хуки для людей со входом (подключает api/app.ts):
 * - тело с полем `who` (заметки и т. п.) подписывается самим человеком — `user:<id>`, подделать подпись нельзя;
 * - GET /api/projects — только свои проекты, и у проектов вырезаны пути и команды машины;
 * - владелец отключил человека (PATCH /api/users/:id disabled) — все его сессии отзываются сразу.
 */
export function registerUserGuard(app: FastifyInstance, deps: UserAuthDeps): void {
  const { db } = deps;
  const routes: { method: string; url: string }[] = [];
  ROUTES.set(app, routes);
  app.addHook("onRoute", (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) routes.push({ method: String(m).toUpperCase(), url: r.url });
  });

  app.addHook("preValidation", async (req) => {
    const uid = requestUser.get(req);
    if (uid === undefined) return;
    const body = req.body;
    if (body && typeof body === "object" && !Array.isArray(body) && "who" in body) {
      (body as Record<string, unknown>).who = userWho(uid);
    }
  });

  app.addHook("onSend", async (req, reply, payload) => {
    const route = req.routeOptions?.url;
    const uid = requestUser.get(req);
    if (uid !== undefined && req.method === "GET" && reply.statusCode === 200) {
      if (route === "/api/projects") {
        const mine = memberProjectIds(db, uid);
        return reshape(payload, (v) =>
          Array.isArray(v)
            ? v.filter((p) => mine.has(Number((p as { id?: unknown }).id))).map((p) => redactProject(p as Record<string, unknown>))
            : [],
        );
      }
      if (route === "/api/projects/:id") return reshape(payload, (v) => redactProject(v as Record<string, unknown>));
    }
    if (route === "/api/users/:id" && req.method === "PATCH" && reply.statusCode >= 200 && reply.statusCode < 300) {
      const body = req.body as { disabled?: unknown } | undefined;
      const id = Number((req.params as { id?: string }).id);
      if (body?.disabled === true && Number.isSafeInteger(id)) revokeAllUserSessions(db, id, deps.now());
    }
    return payload;
  });
}
