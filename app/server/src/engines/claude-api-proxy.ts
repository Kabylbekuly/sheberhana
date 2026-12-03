import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { readApiKey } from "./claude-api.ts";

/**
 * Локальный прокси движка `claude-api`: настоящий ключ API не передаётся процессу агента. Процесс claude
 * получает `ANTHROPIC_BASE_URL` на этот прокси и одноразовый токен запуска вместо ключа; прокси меняет токен
 * на ключ из файла и передаёт запрос в Anthropic потоком. Токен действует, только пока идёт запуск.
 * Сам файл ключа (как и прочие файлы секретов из SECRET_FILES) прокси от агента не прячет. Прямое чтение и запись
 * его агентом и потомками запрещает песочница процесса claude (sandbox.ts, Seatbelt, только macOS; без неё агент не
 * запускается, кроме явного SHEBERHANA_ALLOW_UNSANDBOXED=1). Процесс, запущенный через launchd копией системной
 * программы, песочницу не наследует и файл прочитает — полная изоляция в отдельной задаче.
 */

export interface ClaudeApiProxyOptions {
  /** Файл ключа API; читается на каждый запрос. */
  keyFile: string;
  /** Адрес Anthropic. Параметр только для тестов: в сервисе всегда https://api.anthropic.com. */
  upstream?: string;
}

export interface ClaudeApiProxy {
  /** Адрес прокси `http://127.0.0.1:<порт>`; сервер поднимается при первом вызове. */
  url(): Promise<string>;
  /** Новый токен запуска (64 hex-символа). */
  issue(): string;
  /** Снять токен: дальше с ним — 401. */
  revoke(token: string): void;
  /** Остановить сервер (тесты). */
  close(): Promise<void>;
}

const UPSTREAM = "https://api.anthropic.com";
/**
 * Белый список: токен запуска у агента, поэтому на настоящем ключе доступны только эндпоинты, которые нужны
 * Claude CLI для работы, — сообщения и подсчёт токенов (только POST). Остальной API (файлы, пакеты, модели,
 * админка) — 404. Путь сравнивается целиком, без нормализации: `/v1/messages/../files` сюда не попадёт.
 */
const ALLOWED = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
/** Заголовки, которые не уходят в Anthropic: токен запуска, чужой хост и заголовки соединения. */
const DROP = new Set(["x-api-key", "authorization", "host", "connection", "keep-alive", "proxy-authorization", "proxy-connection"]);

export function createClaudeApiProxy({ keyFile, upstream = UPSTREAM }: ClaudeApiProxyOptions): ClaudeApiProxy {
  const target = new URL(upstream);
  const client = target.protocol === "https:" ? https : http;
  const tokens = new Set<string>();
  let server: http.Server | undefined;
  let listening: Promise<string> | undefined;

  function known(given: string | undefined): boolean {
    if (!given) return false;
    const a = Buffer.from(given);
    let ok = false;
    for (const t of tokens) {
      const b = Buffer.from(t);
      if (a.length === b.length && timingSafeEqual(a, b)) ok = true;
    }
    return ok;
  }

  function tokenOf(req: http.IncomingMessage): string | undefined {
    const x = req.headers["x-api-key"];
    if (typeof x === "string") return x;
    const auth = req.headers.authorization;
    return auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
  }

  function reply(res: http.ServerResponse, status: number, text = ""): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(text);
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    req.on("error", () => {});
    res.on("error", () => {});
    const path = req.url ?? "";
    const q = path.indexOf("?");
    if (!ALLOWED.has(q < 0 ? path : path.slice(0, q))) return reply(res, 404);
    if (req.method !== "POST") return reply(res, 405);
    if (!known(tokenOf(req))) return reply(res, 401);
    const r = await readApiKey(keyFile);
    if ("error" in r) return reply(res, 503, r.error);

    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k) && v !== undefined) headers[k] = v;
    headers["x-api-key"] = r.key;

    const up = client.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method: req.method,
      path,
      headers,
    });
    up.on("response", (upRes) => {
      upRes.on("error", () => res.destroy());
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", () => reply(res, 502, "Anthropic недоступен"));
    // Обрыв клиента (посреди тела или ответа) — гасим запрос к Anthropic.
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  }

  return {
    url() {
      listening ??= new Promise<string>((resolve, reject) => {
        const s = http.createServer((req, res) => {
          handle(req, res).catch(() => reply(res, 500));
        });
        // on, а не once: ошибка после старта не должна остаться без обработчика. Сбрасываем адрес
        // только до старта — иначе следующий url() поднял бы второй сервер рядом с живым первым.
        let started = false;
        s.on("error", (e) => {
          if (started) return;
          listening = undefined;
          reject(e);
        });
        s.listen(0, "127.0.0.1", () => {
          started = true;
          s.unref();
          server = s;
          resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`);
        });
      });
      return listening;
    },
    issue() {
      const t = randomBytes(32).toString("hex");
      tokens.add(t);
      return t;
    },
    revoke(token) {
      tokens.delete(token);
    },
    close() {
      const s = server;
      server = undefined;
      listening = undefined;
      tokens.clear();
      if (!s) return Promise.resolve();
      s.closeAllConnections();
      return new Promise((resolve) => s.close(() => resolve()));
    },
  };
}
