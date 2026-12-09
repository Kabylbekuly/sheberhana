import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function loadOrCreateToken(home: string): string {
  const file = path.join(home, "token");
  try {
    fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  const token = fs.readFileSync(file, "utf8").trim();
  if (token === "") throw new Error("Файл токена пуст: " + file);
  return token;
}

export function checkAuthHeader(header: string | undefined, token: string): boolean {
  if (!header || !token) return false;
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const given = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(token);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

/** Префикс личного ключа MCP: отличает его от общего токена владельца (64 hex). */
export const MCP_KEY_PREFIX = "qjk_";

/** Новый личный ключ MCP: префикс и 32 случайных байта hex. */
export function newMcpKey(): string {
  return MCP_KEY_PREFIX + crypto.randomBytes(32).toString("hex");
}

/** Хеш ключа MCP для хранения в базе (sha256 hex): сам ключ не хранится. */
export function mcpKeyHash(key: string): string {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

/** Ключ из заголовка `Authorization: Bearer qjk_…`; другой заголовок — null. */
export function bearerMcpKey(header: string | undefined): string | null {
  const prefix = "Bearer ";
  if (!header || !header.startsWith(prefix)) return null;
  const key = header.slice(prefix.length).trim();
  return key.startsWith(MCP_KEY_PREFIX) && key.length > MCP_KEY_PREFIX.length ? key : null;
}

/** Кука входа браузера: ставится при выдаче index.html, по ней сайт ходит в /api без заголовка. */
export const TOKEN_COOKIE = "sheberhana_token";

export function tokenCookie(token: string): string {
  // http на 127.0.0.1 — без Secure; SameSite=Strict — чужие страницы куку не пошлют
  return `${TOKEN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

export function checkAuthCookie(header: string | undefined, token: string): boolean {
  if (!header || !token) return false;
  const expected = Buffer.from(token);
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== TOKEN_COOKIE) continue;
    const given = Buffer.from(part.slice(eq + 1).trim());
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return true;
  }
  return false;
}

/**
 * Запрос со своей страницы: `Host` — `127.0.0.1:<порт>` или `localhost:<порт>` (против DNS rebinding),
 * `Origin`, если есть, — `http://` того же адреса. Обязательна для запросов по куке.
 */
export function isOwnOrigin(
  headers: { host?: string | undefined; origin?: string | undefined },
  port: number | undefined,
): boolean {
  if (port === undefined) return false;
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
  const host = headers.host?.toLowerCase();
  if (host === undefined || !allowed.includes(host)) return false;
  const origin = headers.origin?.toLowerCase();
  return origin === undefined || allowed.some((h) => origin === `http://${h}`);
}

/** Кука входа с телефона (по одноразовому QR): секрет сессии, в базе — его хеш (db/pair.ts). */
export const SESSION_COOKIE = "sheberhana_session";

/** Срок куки входа с телефона: 30 дней (отзыв — DELETE /api/pair/sessions). */
export const SESSION_MAX_AGE_SEC = 30 * 24 * 3600;

export function sessionCookie(secret: string): string {
  // телефон ходит через tailscale serve по https — кука только Secure
  return `${SESSION_COOKIE}=${secret}; Max-Age=${SESSION_MAX_AGE_SEC}; Secure; HttpOnly; SameSite=Strict; Path=/`;
}

/** Значение куки по имени из заголовка `Cookie`; нет — undefined. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq >= 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

const TAILNET_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\.ts\.net$/;

/**
 * Запрос с адреса tailnet через `tailscale serve`: сервис слушает только 127.0.0.1, serve проксирует к нему
 * с исходным `Host` (`<машина>.<tailnet>.ts.net`). `Origin`, если есть, — `https://` того же адреса.
 */
export function isTailnetOrigin(headers: { host?: string | undefined; origin?: string | undefined }): boolean {
  const host = headers.host?.toLowerCase();
  if (host === undefined || !TAILNET_HOST.test(host)) return false;
  const origin = headers.origin?.toLowerCase();
  return origin === undefined || origin === `https://${host}`;
}

/**
 * Чтение (GET) с телефона — доска, задачи, внимание, ответы, уведомления, БЗ. Закрыто: обзор папок машины,
 * резервные копии, настройки (запуск, маршрутизация, уведомления/Telegram) и данные агентов, движков, моделей, ролей
 * (инструкции, разрешённые команды).
 */
const PHONE_READ_DENY = [
  /^\/api\/fs(\/|$)/,
  /^\/api\/backup(\/|$)/,
  /^\/api\/agents(\/|$)/,
  /^\/api\/engines(\/|$)/,
  /^\/api\/models(\/|$)/,
  /^\/api\/roles(\/|$)/,
  /^\/api\/launch\/settings$/,
  /^\/api\/routing(\/|$)/,
  /^\/api\/projects\/[^/]+\/routing(\/|$)/,
  /^\/api\/notifications\/settings$/,
];

/**
 * Запись с телефона — только то, ради чего он есть: ответить агенту, принять/вернуть/влить, оценить,
 * прочитать уведомления, подписаться на push, отозвать входы. Создание задач, правка задач (поле check —
 * команда на машине), настройки, модели, агенты, проекты, токены и новые пары — только с компьютера.
 */
const PHONE_WRITE_ALLOW: { method: string; path: RegExp }[] = [
  { method: "POST", path: /^\/api\/projects\/[^/]+\/tasks\/[^/]+\/(note|hold|resume|answer|approve|reject|return|rating|pr)$/ },
  // окно «Терминал» задачи (api/live.ts): сообщение агенту, «Остановить», «Продолжить» — то же, что ответить агенту
  { method: "POST", path: /^\/api\/projects\/[^/]+\/tasks\/[^/]+\/live\/(input|stop|continue)$/ },
  { method: "POST", path: /^\/api\/projects\/[^/]+\/merge$/ },
  { method: "POST", path: /^\/api\/projects\/[^/]+\/kb\/questions\/[^/]+\/answer$/ },
  { method: "POST", path: /^\/api\/orchestras\/[^/]+\/messages$/ },
  { method: "POST", path: /^\/api\/notifications\/(read-all|[^/]+\/read)$/ },
  { method: "POST", path: /^\/api\/push\/subscribe$/ },
  { method: "DELETE", path: /^\/api\/push\/subscribe$/ },
  { method: "DELETE", path: /^\/api\/pair\/sessions$/ },
];

/** Можно ли входу с телефона (кука `sheberhana_session`) этот запрос; `path` — без query. */
export function phoneAllowed(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET") return !PHONE_READ_DENY.some((re) => re.test(path));
  return PHONE_WRITE_ALLOW.some((r) => r.method === m && r.path.test(path));
}

/** Порт, на котором сокет запроса принят (для проверки `Host`). */
export function localPort(socket: { localPort?: number | undefined } | undefined): number | undefined {
  const p = socket?.localPort;
  return typeof p === "number" && p > 0 ? p : undefined;
}
