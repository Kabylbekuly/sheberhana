import fs from "node:fs/promises";
import path from "node:path";
import type { PlanWindow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

/**
 * Лимит подписки Codex из журналов сессий `<CODEX_HOME>/sessions/YYYY/MM/DD/*.jsonl`: после каждого ответа codex пишет
 * событие `token_count` с `rate_limits` — primary (окно 5 часов) и secondary (неделя): used_percent, window_minutes,
 * resets_at (unix-секунды). Это цифры самого провайдера на момент записи. `codex /status` без терминала не работает,
 * поэтому журнал — единственный источник без запроса к модели.
 */

/** Снимок лимитов из одной строки журнала. */
export interface CodexLimits {
  /** Время записи события (местное). */
  time: string;
  plan?: string;
  windows: { used_percent: number; window_minutes: number | null; resets_at: number | null }[];
}

function obj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Строка журнала → снимок лимитов; не token_count или лимитов нет (primary и secondary пусты) — null. */
export function parseCodexLine(line: string): CodexLimits | null {
  if (!line.includes('"rate_limits"')) return null;
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  const o = obj(d);
  const payload = obj(o.payload);
  if (payload.type !== "token_count") return null;
  const rl = obj(payload.rate_limits);
  const windows: CodexLimits["windows"] = [];
  for (const key of ["primary", "secondary"] as const) {
    const w = obj(rl[key]);
    const used = num(w.used_percent);
    if (used === null || used < 0) continue;
    const minutes = num(w.window_minutes);
    const resets = num(w.resets_at);
    windows.push({ used_percent: used, window_minutes: minutes !== null && minutes > 0 ? Math.round(minutes) : null, resets_at: resets !== null && resets > 0 ? resets : null });
  }
  if (windows.length === 0) return null;
  const ts = typeof o.timestamp === "string" ? new Date(o.timestamp) : null;
  if (!ts || !Number.isFinite(ts.getTime())) return null;
  const plan = typeof rl.plan_type === "string" && rl.plan_type !== "" ? rl.plan_type : undefined;
  return { time: nowSecond(ts), ...(plan ? { plan } : {}), windows };
}

/** Последний снимок в тексте журнала (по порядку строк). */
export function lastCodexLimits(text: string): CodexLimits | null {
  const lines = text.split("\n");
  for (let n = lines.length - 1; n >= 0; n--) {
    const r = parseCodexLine(lines[n]!);
    if (r) return r;
  }
  return null;
}

function windowId(minutes: number | null, n: number): string {
  if (minutes === 300) return "five_hour";
  if (minutes === 10080) return "seven_day";
  return minutes ? `${minutes}m` : n === 0 ? "primary" : "secondary";
}

/**
 * Снимок → окна сводки. Окно, чей сброс уже прошёл, — 0% без времени сброса: после сброса codex ничего не записал,
 * значит, наших запусков в новом окне ещё не было.
 */
export function codexWindows(l: CodexLimits, now: Date): PlanWindow[] {
  return l.windows.map((w, n) => {
    const reset = w.resets_at === null ? null : new Date(w.resets_at * 1000);
    const passed = reset !== null && reset.getTime() <= now.getTime();
    return {
      id: windowId(w.window_minutes, n),
      minutes: w.window_minutes,
      used_pct: passed ? 0 : w.used_percent,
      resets_at: reset && !passed ? nowSecond(reset) : null,
      source: "session_log" as const,
    };
  });
}

/** Сколько последних файлов журнала смотреть; хвост файла — до TAIL_BYTES. */
const MAX_FILES = 40;
const TAIL_BYTES = 1024 * 1024;

async function subdirsDesc(dir: string): Promise<string[]> {
  try {
    const list = await fs.readdir(dir, { withFileTypes: true });
    return list.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  } catch {
    return [];
  }
}

/** Самые свежие файлы журнала папки sessions: обход годов/месяцев/дней от новых, до MAX_FILES файлов. */
async function recentFiles(sessions: string): Promise<{ file: string; mtime: number }[]> {
  const out: { file: string; mtime: number }[] = [];
  for (const y of await subdirsDesc(sessions)) {
    for (const m of await subdirsDesc(path.join(sessions, y))) {
      for (const d of await subdirsDesc(path.join(sessions, y, m))) {
        const dir = path.join(sessions, y, m, d);
        let names: string[] = [];
        try {
          names = (await fs.readdir(dir)).filter((n) => n.endsWith(".jsonl"));
        } catch {
          continue;
        }
        for (const n of names) {
          try {
            const st = await fs.stat(path.join(dir, n));
            out.push({ file: path.join(dir, n), mtime: st.mtimeMs });
          } catch {
            // файл исчез — пропускаем
          }
        }
        if (out.length >= MAX_FILES) return out;
      }
    }
  }
  return out;
}

async function readTail(file: string): Promise<string> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    // первая строка хвоста может быть обрезана — отбрасываем её
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Свежайший снимок лимитов по папкам CODEX_HOME (у сервиса — своя `~/.sheberhana/codex-home`, у владельца — `~/.codex`).
 * Файлы — от самых недавно изменённых; берётся самый новый по времени события. Журналов нет — null.
 */
export async function latestCodexLimits(homes: string[]): Promise<CodexLimits | null> {
  const files: { file: string; mtime: number }[] = [];
  for (const h of [...new Set(homes.map((x) => path.resolve(x)))]) files.push(...(await recentFiles(path.join(h, "sessions"))));
  files.sort((a, b) => b.mtime - a.mtime);
  let best: CodexLimits | null = null;
  for (const f of files.slice(0, MAX_FILES)) {
    // файл изменён раньше лучшего события — в нём новее не будет
    if (best && f.mtime < new Date(best.time.replace(" ", "T")).getTime() - 1000) break;
    let text: string;
    try {
      text = await readTail(f.file);
    } catch {
      continue;
    }
    const r = lastCodexLimits(text);
    if (r && (!best || r.time > best.time)) best = r;
  }
  return best;
}
