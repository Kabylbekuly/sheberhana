import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyReply, FastifyRequest } from "fastify";

/** Папка собранного сайта: `SHEBERHANA_WEB_DIST` или `app/web/dist` рядом с сервером. */
export function webDistDir(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.SHEBERHANA_WEB_DIST;
  if (given) return path.resolve(given);
  return fileURLToPath(new URL("../../../web/dist", import.meta.url));
}

export function hasSite(dir: string | undefined): dir is string {
  return dir !== undefined && fs.existsSync(path.join(dir, "index.html"));
}

/** Путь сайта, а не API: GET/HEAD вне `/api` и `/mcp` — отдаются без токена. */
export function isSitePath(method: string, url: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const p = url.split("?")[0]!;
  return !(p === "/api" || p.startsWith("/api/") || p === "/mcp" || p.startsWith("/mcp/"));
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

function contentType(file: string): string {
  return TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** Файл внутри `dir` по пути адреса; `..` и выход за папку — null. */
function resolveInside(dir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const root = path.resolve(dir);
  const file = path.resolve(root, "." + path.posix.normalize("/" + decoded));
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  return file;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Ответ сайта: файл из сборки, иначе `index.html` (маршруты — на клиенте). Нет сборки — 503 с подсказкой.
 * Куку входа сайт не ставит никогда: её выдаёт одноразовая ссылка из `sheberhana open` (api/owner-login.ts),
 * иначе любой процесс машины получил бы токен простым `GET /`. `token` в opts остался для совместимости вызова.
 */
export function sendSite(req: FastifyRequest, reply: FastifyReply, opts: { dir: string | undefined; token?: string }) {
  const { dir } = opts;
  if (!hasSite(dir)) {
    return reply
      .code(503)
      .header("content-type", "text/plain; charset=utf-8")
      .header("cache-control", "no-cache")
      .send("сайт не собран: npm run build в app/\n");
  }
  const urlPath = req.url.split("?")[0]!;
  const file = resolveInside(dir, urlPath);
  if (file === null) {
    return reply.code(400).header("content-type", "text/plain; charset=utf-8").send("плохой путь\n");
  }
  if (isFile(file) && path.basename(file) !== "index.html") {
    // хешированные ассеты Vite (`/assets/...`) не меняются — долгий кэш; прочее — с перепроверкой
    const immutable = urlPath.startsWith("/assets/");
    return reply
      .header("content-type", contentType(file))
      .header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache")
      .send(fs.readFileSync(file));
  }
  // пропавший ассет — честный 404, а не index.html под видом скрипта
  if (urlPath.startsWith("/assets/")) {
    return reply.code(404).header("content-type", "text/plain; charset=utf-8").send("нет такого файла\n");
  }
  reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-cache");
  return reply.send(fs.readFileSync(path.join(dir, "index.html")));
}
