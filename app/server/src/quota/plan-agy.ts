import { execFile } from "node:child_process";
import type { PlanWindow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

/**
 * Лимит подписки Antigravity из `agy -p /usage --output-format json`: команда локальная (модель не вызывается,
 * расход 0), отвечает JSON с группами моделей и их окнами — так же его читает Orca. Пример группы:
 * `{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.02,"reset_time":"2026-12-09T14:22:03Z"}]}`.
 * Вход — тот же, что у CLI владельца; токен сервис не видит.
 */

export type RunAgyUsage = () => Promise<string>;

export const AGY_USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"] as const;
const EXEC_TIMEOUT_MS = 45_000;

/**
 * Ключ группы для id окна: окно привязано к моделям группы, и выбор агента (windowsForModel) сравнивает его с id модели
 * агента подстрокой; «|» — любая из подстрок.
 */
export function agyGroupKey(name: string): string {
  const n = name.toLowerCase();
  const keys = ["gemini", "claude", "gpt"].filter((k) => n.includes(k));
  return keys.length > 0 ? keys.join("|") : n.replace(/\s*models?\s*$/, "").trim().replace(/\s+/g, "-");
}

function windowOf(w: unknown): { id: "five_hour" | "seven_day"; minutes: number } | null {
  const s = typeof w === "string" ? w.toLowerCase() : "";
  if (s === "weekly" || s === "week" || s === "7d") return { id: "seven_day", minutes: 10080 };
  if (s === "5h" || s === "five_hour" || s === "5-hour") return { id: "five_hour", minutes: 300 };
  return null;
}

/** Окна из ответа `agy /usage`; ответ не JSON или без групп — пустой список с причиной. */
export function parseAgyUsage(text: string): { windows: PlanWindow[]; reason?: string } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { windows: [], reason: "agy /usage ответил не JSON" };
  }
  const groups = (body as { command?: { data?: { groups?: unknown } } } | null)?.command?.data?.groups;
  if (!Array.isArray(groups)) return { windows: [], reason: "agy /usage не прислал групп лимитов" };
  const windows: PlanWindow[] = [];
  for (const g of groups as { name?: unknown; buckets?: unknown }[]) {
    if (typeof g?.name !== "string" || !Array.isArray(g.buckets)) continue;
    const key = agyGroupKey(g.name);
    const model = g.name.replace(/\s*models?\s*$/i, "").trim();
    for (const b of g.buckets as { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown }[]) {
      const w = windowOf(b?.window);
      const left = typeof b?.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : null;
      if (!w || left === null) continue;
      const reset = typeof b.reset_time === "string" && b.reset_time ? new Date(b.reset_time) : null;
      windows.push({
        id: `${w.id}:${key}`,
        minutes: w.minutes,
        model,
        used_pct: Math.min(100, Math.max(0, Math.round((1 - left) * 100))),
        resets_at: reset && !Number.isNaN(reset.getTime()) ? nowSecond(reset) : null,
        source: "cli",
      });
    }
  }
  return windows.length > 0 ? { windows } : { windows, reason: "agy /usage не прислал окон лимита" };
}

/** Запуск `agy -p /usage` без автообновления CLI. */
export function execAgyUsage(bin = "agy"): RunAgyUsage {
  return () =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        [...AGY_USAGE_ARGS],
        { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
        (err, stdout, stderr) => {
          if (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === "ENOENT") reject(new Error("agy не установлен"));
            else reject(new Error(`agy /usage: ${String(stderr).trim().split("\n")[0]?.slice(0, 200) || err.message.split("\n")[0]}`));
          } else resolve(String(stdout));
        },
      );
    });
}
