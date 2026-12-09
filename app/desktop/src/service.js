// Связь настольного приложения со службой sheberhana: адрес, health, запуск через launchd, одноразовая ссылка входа.
// Своего сервера приложение не держит (решение владельца 09.12.2026): только подключается к службе
// и при надобности поднимает её так же, как `sheberhana start` (app/scripts/sheberhana.ts).
// Здесь нет Electron — модуль проверяется обычным node --test.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Метка службы launchd (app/scripts/launchd.ts). */
export const LABEL = "dev.sheberhana.service";
/** Начало пути одноразовой ссылки входа (server/src/api/owner-login.ts). */
export const OWNER_LINK_PREFIX = "/login/owner/";

/** Порт, папка данных и адрес службы — как в app/scripts/sheberhana.ts (context). */
export function serviceConfig(env = process.env, userHome = os.homedir()) {
  const raw = Number(env.SHEBERHANA_PORT ?? 4310);
  const port = Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : 4310;
  const home = env.SHEBERHANA_HOME || path.join(userHome, ".sheberhana");
  return {
    port,
    home,
    origin: `http://127.0.0.1:${port}`,
    plist: path.join(userHome, "Library", "LaunchAgents", `${LABEL}.plist`),
  };
}

/** Токен владельца из файла; нет файла — undefined. Значение никуда не пишется. */
export function readToken(cfg) {
  try {
    return fs.readFileSync(path.join(cfg.home, "token"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function authHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Служба отвечает на /api/health и говорит ok. */
export async function isHealthy(cfg, { fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  try {
    const res = await fetchImpl(`${cfg.origin}/api/health`, {
      headers: authHeaders(readToken(cfg)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.ok === true;
  } catch {
    return false;
  }
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Запустить службу как `sheberhana start`: загружена — kickstart, нет — bootstrap plist.
 * Не установлена (нет plist) — понятная ошибка: ставит её `sheberhana install`.
 */
export async function startService(cfg, { runImpl = run, uid = process.getuid?.() ?? 501, exists = fs.existsSync } = {}) {
  if (process.platform !== "darwin") throw new Error("служба запускается через launchd только на macOS — запустите сервис вручную");
  if (!exists(cfg.plist)) throw new Error("служба не установлена: выполните в терминале sheberhana install");
  const target = `gui/${uid}/${LABEL}`;
  const printed = await runImpl("/bin/launchctl", ["print", target]);
  const args = printed.code === 0 ? ["kickstart", target] : ["bootstrap", `gui/${uid}`, cfg.plist];
  const res = await runImpl("/bin/launchctl", args);
  if (res.code !== 0) {
    const why = res.stderr.trim().split("\n")[0];
    throw new Error(`launchctl ${args[0]} не удался (код ${res.code}${why ? `: ${why}` : ""})`);
  }
}

/** Ждать health до timeoutMs; true — поднялась. */
export async function waitHealthy(cfg, { timeoutMs = 30_000, stepMs = 500, check = isHealthy, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let waited = 0; ; waited += stepMs) {
    if (await check(cfg)) return true;
    if (waited >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

/**
 * Одноразовая ссылка входа, как у `sheberhana open`: POST /api/owner-login с токеном владельца.
 * Нет токена или ответа — undefined, окно откроет сайт без входа (экран «Вход»). Код ссылки не логируется.
 */
export async function ownerLoginUrl(cfg, { fetchImpl = fetch } = {}) {
  const token = readToken(cfg);
  if (!token) return undefined;
  try {
    const res = await fetchImpl(`${cfg.origin}/api/owner-login`, {
      method: "POST",
      headers: authHeaders(token),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const p = (await res.json())?.path;
    if (typeof p !== "string" || !p.startsWith(OWNER_LINK_PREFIX) || !/^[A-Za-z0-9_-]+$/.test(p.slice(OWNER_LINK_PREFIX.length))) {
      return undefined;
    }
    return `${cfg.origin}${p}`;
  } catch {
    return undefined;
  }
}

/** Адрес можно открыть в окне: только сама служба на 127.0.0.1:<порт>. */
export function isServiceUrl(cfg, url) {
  try {
    return new URL(url).origin === cfg.origin;
  } catch {
    return false;
  }
}

/** Адрес можно отдать системному браузеру: только http(s), без file:, javascript: и прочего. */
export function isExternalUrl(url) {
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:" || p === "mailto:";
  } catch {
    return false;
  }
}
