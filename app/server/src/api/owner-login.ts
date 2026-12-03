import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { ApiError } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { isMcpRequest } from "./audit.ts";
import { setAuditMeta } from "../core/audit.ts";
import { nowSecond } from "../core/time.ts";
import { insertAudit } from "../db/audit.ts";
import { checkAuthHeader, isOwnOrigin, localPort, tokenCookie } from "../token.ts";

// Вход владельца в браузере (SPR-62-SERVER-OWNER_LOGIN_LINK): сайт сам куку с токеном не ставит (api/site.ts).
// `sheberhana open` читает файл токена (агентам он закрыт песочницей), просит здесь одноразовую ссылку и открывает её;
// переход по ссылке со своего адреса ставит куку sheberhana_token. Адрес ссылки — под `/login/`, поэтому код
// в лог запросов не пишется (redactLoginUrl в app.ts), а в журнал действий попадает только факт входа.

/** Срок одноразовой ссылки. */
export const OWNER_LINK_TTL_MS = 60_000;
/** Сколько ссылок живёт одновременно: новая вытесняет самую старую. */
export const OWNER_LINK_MAX = 5;
/** Начало адреса ссылки; дальше — код. */
export const OWNER_LINK_PREFIX = "/login/owner/";

export interface OwnerLinks {
  /** Новый код (32 случайных байта, base64url); в памяти остаётся только его SHA-256. */
  issue(): { code: string; expiresAt: number };
  /** Обменять код: true — код верный, не просрочен и ещё не использован. Код тратится при любом исходе. */
  redeem(code: string): boolean;
  /** Сколько кодов сейчас хранится (для тестов вытеснения). */
  size(): number;
}

const hash = (code: string): string => crypto.createHash("sha256").update(code, "utf8").digest("hex");

export function createOwnerLinks(opts: { now?: () => number; store?: Map<string, number> } = {}): OwnerLinks {
  const now = opts.now ?? (() => Date.now());
  // SHA-256 кода → срок (мс); порядок вставки — от старых к новым. Хранилище можно передать (как часы) — тест видит, что в нём
  const codes = opts.store ?? new Map<string, number>();

  function prune(): void {
    const t = now();
    for (const [h, exp] of codes) if (exp <= t) codes.delete(h);
  }

  return {
    issue() {
      prune();
      while (codes.size >= OWNER_LINK_MAX) codes.delete(codes.keys().next().value!);
      const code = crypto.randomBytes(32).toString("base64url");
      const expiresAt = now() + OWNER_LINK_TTL_MS;
      codes.set(hash(code), expiresAt);
      return { code, expiresAt };
    },
    redeem(code) {
      const h = hash(code);
      const exp = codes.get(h);
      codes.delete(h);
      return exp !== undefined && exp > now();
    },
    size() {
      return codes.size;
    },
  };
}

/** Кука входа владельца — ровно tokenCookie(): сессионная, без Max-Age. В ней сырой токен владельца, а отозвать
 *  её сервер не может (только сменой токена), поэтому она не переживает закрытие браузера — заново `sheberhana open`. */
export function ownerLoginCookie(token: string): string {
  return tokenCookie(token);
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerOwnerLogin(app, { db: ctx.db, token: ctx.token });
}

export function registerOwnerLogin(
  app: FastifyInstance,
  deps: { db: DatabaseSync; token: string; links?: OwnerLinks },
): void {
  const { db, token } = deps;
  const links = deps.links ?? createOwnerLinks();

  // выдать ссылку — только по заголовку с токеном владельца: кука браузера, телефон, люди и MCP ссылку не получают
  app.post("/api/owner-login", async (req, reply) => {
    if (isMcpRequest(req) || !checkAuthHeader(req.headers.authorization, token)) {
      const body: ApiError = { error: "forbidden", message: "ссылку входа выдаёт только sheberhana open по токену владельца" };
      return reply.code(403).send(body);
    }
    const issued = links.issue();
    // в журнал — только факт выдачи: код живёт лишь в ответе
    setAuditMeta(req, { action: "owner.login_link", target: "owner", details: {} });
    reply.header("cache-control", "no-store");
    return { path: OWNER_LINK_PREFIX + issued.code, expires: nowSecond(new Date(issued.expiresAt)) };
  });

  // открыть ссылку: страница без токена (путь сайта); HEAD не регистрируем — предпросмотр ссылки не тратит код
  app.get<{ Params: { code: string } }>(`${OWNER_LINK_PREFIX}:code`, { exposeHeadRoute: false }, async (req, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    // чужой Host или Origin (DNS rebinding, чужая страница) — без куки и без траты кода
    if (!isOwnOrigin(req.headers, localPort(req.socket))) return reply.redirect("/", 302);
    if (!links.redeem(req.params.code)) return reply.redirect("/", 302);
    // код уже погашен: сбой журнала (база занята) не должен оставить владельца без входа
    try {
      insertAudit(db, { actor: "owner", action: "owner.login", target: "browser", project_id: null, details: {} });
    } catch (err) {
      req.log.warn({ err }, "owner.login: журнал действий не записан");
    }
    return reply.header("set-cookie", ownerLoginCookie(token)).redirect("/", 302);
  });
}
