import path from "node:path";
import { nowSecond } from "../core/time.ts";

// Лог запуска движка и округление стоимости (вынесено из worker-execute.ts: потолок строк в runner-worker.test.ts).

/** Файл лога запуска. */
export function runLogPath(logsDir: string, runId: number): string {
  return path.join(logsDir, `run-${runId}.log`);
}

/** Строка лога запуска: время, тип, текст в одну строку. */
export function logLine(type: string, text: string): string {
  return `${nowSecond()} ${type} ${text.replace(/\r?\n/g, "\\n")}\n`;
}

/** Стоимость с округлением до 4 знаков, как `%.4f` в kit: 0.06078220000000001 → 0.0608. */
export function roundCost(usd: number): number {
  return Math.round(usd * 10000) / 10000;
}
