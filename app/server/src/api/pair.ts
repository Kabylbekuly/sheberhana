import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { PhonePairSchema, PhoneSessionListSchema, PhoneSessionRevokeResultSchema } from "@sheberhana/shared";
import type { ApiError } from "@sheberhana/shared";
import { getAuditMeta } from "../core/audit.ts";
import { nowSecond } from "../core/time.ts";
import { insertAudit } from "../db/audit.ts";
import { insertPairSession, listPairSessions, revokeAllPairSessions } from "../db/pair.ts";
import { withTx } from "../db/tx.ts";
import { localPort, SESSION_MAX_AGE_SEC, sessionCookie } from "../token.ts";

// Вход с телефона: владелец выдаёт одноразовый код (QR), телефон открывает его через tailscale serve,
// получает долгоживущую куку сессии. Сервис по-прежнему слушает только 127.0.0.1.
// Модуль без `register`: app.ts подключает его сам (нужны подмены tailscale и часов).

/** Актор журнала действий для запросов по куке входа с телефона. */
export const PHONE_ACTOR = "owner@phone";

export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIR_MAX_FAILURES = 5;
export const PAIR_LOCK_MS = 10 * 60 * 1000;
const DEFAULT_PORT = 4310;

export type RedeemResult = { ok: true; secret: string } | { ok: false; reason: "bad" | "locked" };

export interface Pairing {
  /** Новый код; во время блокировки — null. */
  issue(): { code: string; expiresAt: number } | null;
  /** Обменять код на секрет сессии. Неверный, просроченный и повторный код — `bad`; 5 подряд — блокировка. */
  redeem(code: string): RedeemResult;
  /** Время конца блокировки (мс) или null. */
  lockedUntil(): number | null;
  /** Сбросить выданные, но не использованные коды («Отозвать все»). */
  clearCodes(): void;
}

export function createPairing(opts: { now?: () => number } = {}): Pairing {
  const now = opts.now ?? (() => Date.now());
  const codes = new Map<string, number>(); // код → срок (мс)
  let failures = 0;
  let lockUntil = 0;

  function locked(): boolean {
    if (lockUntil === 0) return false;
    if (now() < lockUntil) return true;
    lockUntil = 0;
    failures = 0;
    return false;
  }

  function prune(): void {
    const t = now();
    for (const [c, exp] of codes) if (exp <= t) codes.delete(c);
  }

  return {
    issue() {
      if (locked()) return null;
      prune();
      const code = crypto.randomBytes(18).toString("base64url");
      const expiresAt = now() + PAIR_CODE_TTL_MS;
      codes.set(code, expiresAt);
      return { code, expiresAt };
    },
    redeem(code) {
      if (locked()) return { ok: false, reason: "locked" };
      const exp = codes.get(code);
      codes.delete(code);
      if (exp === undefined || exp <= now()) {
        failures += 1;
        if (failures >= PAIR_MAX_FAILURES) {
          lockUntil = now() + PAIR_LOCK_MS;
          codes.clear();
          return { ok: false, reason: "locked" };
        }
        return { ok: false, reason: "bad" };
      }
      failures = 0;
      return { ok: true, secret: crypto.randomBytes(32).toString("base64url") };
    },
    lockedUntil() {
      return locked() ? lockUntil : null;
    },
    clearCodes() {
      codes.clear();
    },
  };
}

/** Имя машины в tailnet (`Self.DNSName` без точки в конце) из `tailscale status --json`; нет — null. */
export function parseTailscaleName(json: string): string | null {
  try {
    const data = JSON.parse(json) as { Self?: { DNSName?: unknown } };
    const name = data.Self?.DNSName;
    if (typeof name !== "string") return null;
    const clean = name.replace(/\.$/, "").toLowerCase();
    return /\.ts\.net$/.test(clean) ? clean : null;
  } catch {
    return null;
  }
}

const TAILSCALE_BINS = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

/** Спросить у `tailscale` имя машины; CLI нет, не запущен или не вошёл — null. */
export async function tailscaleName(): Promise<string | null> {
  for (const bin of TAILSCALE_BINS) {
    const out = await new Promise<string | null>((resolve) => {
      execFile(bin, ["status", "--json"], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
        resolve(err ? null : stdout),
      );
    });
    if (out !== null) return parseTailscaleName(out);
  }
  return null;
}

/** Адрес запроса для лога: код из `/pair/<код>` — рабочий вход, пока не истёк, поэтому в лог не пишется. */
export function redactPairUrl(url: string): string {
  return url.replace(/^\/pair\/[^?#]*/, "/pair/***");
}

/** Граница срока входа с телефона: созданные не позже неё уже не действуют (срок как Max-Age куки). */
export function pairSessionCutoff(nowMs: number): string {
  return nowSecond(new Date(nowMs - SESSION_MAX_AGE_SEC * 1000));
}

export interface PairRouteOptions {
  db: DatabaseSync;
  pairing: Pairing;
  /** Имя машины в tailnet; по умолчанию — `tailscale status --json`. */
  tailscaleName?: () => Promise<string | null>;
  now?: () => number;
}

function isPhone(req: FastifyRequest): boolean {
  return getAuditMeta(req)?.actor === PHONE_ACTOR;
}

function lockedBody(until: number, now: number): ApiError {
  const min = Math.max(1, Math.ceil((until - now) / 60000));
  return { error: "locked", message: `слишком много неверных кодов: вход по паре выключен ещё на ${min} мин` };
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><p>${text}</p>`;

export function registerPair(app: FastifyInstance, opts: PairRouteOptions): void {
  const { db, pairing } = opts;
  const now = opts.now ?? (() => Date.now());
  const getName = opts.tailscaleName ?? tailscaleName;

  // выдать код — только владелец (токен или кука своего адреса), не телефон
  app.post("/api/pair", async (req, reply) => {
    if (isPhone(req)) {
      const body: ApiError = { error: "forbidden", message: "код входа выдаёт только компьютер владельца" };
      return reply.code(403).send(body);
    }
    const issued = pairing.issue();
    if (issued === null) return reply.code(429).send(lockedBody(pairing.lockedUntil() ?? now(), now()));
    const port = localPort(req.socket) ?? DEFAULT_PORT;
    const name = await getName().catch(() => null);
    return PhonePairSchema.parse({
      code: issued.code,
      url: name ? `https://${name}/pair/${issued.code}` : null,
      expires: nowSecond(new Date(issued.expiresAt)),
      hint: name
        ? null
        : `tailscale не найден или не вошёл в tailnet: установите Tailscale, выполните \`tailscale serve --bg ${port}\` и выдайте код снова`,
    });
  });

  app.get("/api/pair/sessions", async () =>
    PhoneSessionListSchema.parse({ items: listPairSessions(db, pairSessionCutoff(now())) }),
  );

  app.delete("/api/pair/sessions", async () => {
    pairing.clearCodes();
    return PhoneSessionRevokeResultSchema.parse({ revoked: revokeAllPairSessions(db, nowSecond(new Date(now()))) });
  });

  // открыть код: страница без токена (как сайт); HEAD не регистрируем — предпросмотр ссылки не тратит код
  app.get<{ Params: { code: string } }>("/pair/:code", { exposeHeadRoute: false }, async (req, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const res = pairing.redeem(req.params.code);
    if (!res.ok) {
      const locked = res.reason === "locked";
      return reply
        .code(locked ? 429 : 403)
        .header("content-type", "text/html; charset=utf-8")
        .send(
          locked
            ? page("Вход выключен", "Слишком много неверных кодов. Вход по паре выключен на 10 минут.")
            : page("Код не подошёл", "Код неверный, просрочен или уже использован. Выдайте новый на компьютере."),
        );
    }
    const at = nowSecond(new Date(now()));
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    // сессия и запись в журнале — одной транзакцией: упал аудит — входа в списке нет
    withTx(db, () => {
      const session = insertPairSession(db, res.secret, at, ua);
      insertAudit(db, { actor: PHONE_ACTOR, action: "pair.login", target: String(session.id), project_id: null, details: {} });
    });
    return reply.header("set-cookie", sessionCookie(res.secret)).redirect("/", 302);
  });
}
