import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EngineAccountRef, PlanWindow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { resolveAccountPaths } from "../engines/accounts.ts";
import { readSecretFile, TOKEN_WORDS } from "../engines/claude-login.ts";

/**
 * Лимит подписки Claude из `claude -p /usage`: команда локальная (модель не вызывается, расход 0), печатает строки
 * вида «Current week (all models): 52% used · resets Dec 11 at 5pm (Asia/Almaty)». Вход — тот же, что у CLI
 * владельца (связка ключей); токен сервис не видит и никуда не передаёт.
 */

/** Аргументы: без MCP-серверов и без настроек владельца — так команда втрое быстрее и не запускает его хуки. */
export const CLAUDE_USAGE_ARGS = ["-p", "/usage", "--strict-mcp-config", "--setting-sources", ""] as const;
const EXEC_TIMEOUT_MS = 45_000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const LINE_RE = /^\s*Current\s+(session|week)(?:\s*\(([^)]*)\))?\s*:\s*(\d+(?:\.\d+)?)\s*%\s*used(?:\s*[·•|-]\s*resets?\s+(.+?))?\s*$/i;
const RESET_RE =
  /^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?\s*(?:at|,)?\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?$/i;

/** Сдвиг часового пояса `tz` от UTC в момент `utcMs`, мс. Неизвестный пояс — исключение RangeError. */
function tzOffsetMs(utcMs: number, tz: string): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - utcMs;
}

/** Время на часах пояса `tz` → момент; пояса нет или он неизвестен — по местному времени сервиса. */
function wallTime(y: number, mo: number, d: number, h: number, mi: number, tz: string | undefined): Date {
  if (tz) {
    try {
      const guess = Date.UTC(y, mo, d, h, mi);
      const first = guess - tzOffsetMs(guess, tz);
      return new Date(guess - tzOffsetMs(first, tz));
    } catch {
      // неизвестный пояс — ниже, по местному
    }
  }
  return new Date(y, mo, d, h, mi);
}

/** Год/месяц/день «сейчас» на часах пояса (или местных). */
function todayIn(now: Date, tz: string | undefined): { y: number; mo: number; d: number } {
  if (tz) {
    try {
      const shifted = new Date(now.getTime() + tzOffsetMs(now.getTime(), tz));
      return { y: shifted.getUTCFullYear(), mo: shifted.getUTCMonth(), d: shifted.getUTCDate() };
    } catch {
      // ниже
    }
  }
  return { y: now.getFullYear(), mo: now.getMonth(), d: now.getDate() };
}

/**
 * «Dec 11 at 5pm (Asia/Almaty)», «7:30pm (Europe/Moscow)», «Dec 11, 2026 at 17:00» → местное «YYYY-MM-DD HH:MM:SS».
 * Без года — ближайший такой день не раньше суток назад; без даты — сегодня, а если время прошло — завтра.
 * Не разобрать — null.
 */
export function parseResetText(text: string, now: Date): string | null {
  const m = RESET_RE.exec(text.trim());
  if (!m) return null;
  const [, mon, day, year, hh, mm, ampm, tz] = m;
  let h = Number(hh);
  const mi = mm ? Number(mm) : 0;
  if (ampm) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  }
  if (h > 23 || mi > 59) return null;
  const zone = tz?.trim();
  const today = todayIn(now, zone);
  let at: Date;
  if (mon) {
    const mo = MONTHS.indexOf(mon.toLowerCase());
    if (mo < 0) return null;
    const d = Number(day);
    if (year) at = wallTime(Number(year), mo, d, h, mi, zone);
    else {
      at = wallTime(today.y, mo, d, h, mi, zone);
      if (at.getTime() < now.getTime() - 86_400_000) at = wallTime(today.y + 1, mo, d, h, mi, zone);
    }
  } else {
    at = wallTime(today.y, today.mo, today.d, h, mi, zone);
    if (at.getTime() <= now.getTime()) at = new Date(at.getTime() + 86_400_000);
  }
  return Number.isFinite(at.getTime()) ? nowSecond(at) : null;
}

export interface ClaudeUsageParse {
  windows: PlanWindow[];
  /** Почему окон нет: вход по ключу API, нет входа, непонятный вывод. */
  reason?: string;
}

/** Текст `/usage` (обычный вывод или поле result из `--output-format json`) → окна. */
export function parseClaudeUsage(text: string, now: Date = new Date()): ClaudeUsageParse {
  let body = text;
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const j = JSON.parse(trimmed) as { result?: unknown };
      if (typeof j.result === "string") body = j.result;
    } catch {
      // не JSON — разбираем как текст
    }
  }
  const windows: PlanWindow[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const [, kind, scope, used, reset] = m;
    const week = kind!.toLowerCase() === "week";
    const model = scope && !/^all\b/i.test(scope.trim()) ? scope.trim() : undefined;
    const id = (week ? "seven_day" : "five_hour") + (model ? `:${model.toLowerCase()}` : "");
    if (windows.some((w) => w.id === id)) continue;
    windows.push({
      id,
      minutes: week ? 10080 : 300,
      ...(model ? { model } : {}),
      used_pct: Number(used),
      resets_at: reset ? parseResetText(reset, now) : null,
      source: "cli",
    });
  }
  if (windows.length > 0) return { windows };
  if (/using (an? )?api key/i.test(body)) return { windows, reason: "Claude входит по ключу API — лимита подписки нет" };
  if (/not logged in|please run \/login/i.test(body)) {
    return { windows, reason: "Claude не вошёл в подписку (claude /login)" };
  }
  return { windows, reason: "в выводе /usage нет строк лимита" };
}

export type RunClaudeUsage = () => Promise<string>;

/** Папка, где запускается команда: её сессия не смешивается с проектами владельца. */
export function claudeUsageDir(home: string): string {
  return path.join(path.resolve(home), "plan-usage");
}

/** Запуск `claude -p /usage` в своей папке. Ошибка — исключение с коротким текстом (без окружения и токенов). */
export function execClaudeUsage(home: string, bin = "claude"): RunClaudeUsage {
  return () => runUsage(claudeUsageDir(home), process.env, bin);
}

/** Переменные окружения, которые выбирают вход Claude: у аккаунта они заданы только им самим. */
const LOGIN_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"];

/**
 * `claude -p /usage` для аккаунта, отличного от default: с его долгим токеном и папкой состояния, в своей рабочей папке.
 * Вход владельца (связка ключей, `~/.claude`) не используется: токена нет или файл не годен — отказ с причиной, а не
 * запрос от чужого имени. Токен не попадает в текст ошибки.
 */
export function execClaudeUsageFor(home: string, ref: EngineAccountRef, userHome: string, bin = "claude", env: NodeJS.ProcessEnv = process.env): RunClaudeUsage {
  return async () => {
    const paths = resolveAccountPaths(home, ref, userHome);
    if (!paths.tokenFile) throw new Error(`аккаунт ${ref.engine}/${ref.account_id} не Claude`);
    const t = await readSecretFile(paths.tokenFile, TOKEN_WORDS);
    if ("error" in t) throw new Error(t.error);
    const clean: NodeJS.ProcessEnv = { ...env };
    for (const k of LOGIN_VARS) delete clean[k];
    clean.CLAUDE_CODE_OAUTH_TOKEN = t.value;
    clean.CLAUDE_CONFIG_DIR = paths.state;
    try {
      fs.mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    } catch (e) {
      throw new Error(`нет папки состояния аккаунта: ${(e as NodeJS.ErrnoException).code ?? "ошибка"}`);
    }
    try {
      return await runUsage(path.join(claudeUsageDir(home), `${ref.engine}-${ref.account_id}`), clean, bin);
    } catch (e) {
      throw new Error((e instanceof Error ? e.message : String(e)).split(t.value).join("***"));
    }
  };
}

function runUsage(cwd: string, env: NodeJS.ProcessEnv, bin: string): Promise<string> {
  return (
    new Promise((resolve, reject) => {
      try {
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      } catch (e) {
        reject(new Error(`нет папки ${cwd}: ${(e as NodeJS.ErrnoException).code ?? "ошибка"}`));
        return;
      }
      execFile(bin, [...CLAUDE_USAGE_ARGS], { cwd, env, timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") reject(new Error("claude не установлен"));
          else reject(new Error(`claude /usage: ${String(stderr).trim().split("\n")[0]?.slice(0, 200) || err.message.split("\n")[0]}`));
        } else resolve(String(stdout));
      });
    })
  );
}
