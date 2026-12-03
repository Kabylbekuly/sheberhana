import type { EngineEvent } from "@sheberhana/shared";

/** Строка лога запуска: время `YYYY-MM-DD HH:MM:SS`, тип (`start`, `text`, `step`, `end`), текст с настоящими переводами строк. */
export interface LogLine {
  time: string;
  type: string;
  text: string;
}

/** Больше стольких живых строк не держим: старые отбрасываются. */
export const LIVE_LIMIT = 2000;

const LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (\S+)(?: (.*))?$/;

/** Разобрать файл лога (`logLine` в `server/src/runner/worker.ts`): `\n` в тексте — перенос строки. */
export function parseLog(text: string): LogLine[] {
  const out: LogLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw === "") continue;
    const m = LINE.exec(raw);
    if (m) out.push({ time: m[1], type: m[2], text: (m[3] ?? "").replace(/\\n/g, "\n") });
    else out.push({ time: "", type: "", text: raw.replace(/\\n/g, "\n") });
  }
  return out;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Текущее время в формате лога. */
export function nowLogTime(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Событие движка → строка лога в том же виде, что пишет сервер; `usage` в лог не попадает. */
export function eventLine(e: EngineEvent, time: string = nowLogTime()): LogLine | null {
  switch (e.type) {
    case "text":
      return { time, type: "text", text: e.text };
    case "step":
      return { time, type: "step", text: e.tool ? `${e.tool}: ${e.text}` : e.text };
    case "end":
      return { time, type: "end", text: `код ${e.exit_code ?? "—"}${e.error ? `: ${e.error}` : ""}` };
    case "usage":
      return null;
  }
}

/** Дописать строку в буфер живых строк, держа не больше `LIVE_LIMIT`. */
export function appendLive(buf: LogLine[], line: LogLine, limit: number = LIVE_LIMIT): LogLine[] {
  const next = buf.length >= limit ? buf.slice(buf.length - limit + 1) : buf.slice();
  next.push(line);
  return next;
}

/** `step`: «инструмент: команда» → инструмент отдельно. */
export function splitStep(text: string): { tool: string | null; rest: string } {
  const m = /^([\w.:-]+?): ([\s\S]*)$/.exec(text);
  return m ? { tool: m[1], rest: m[2] } : { tool: null, rest: text };
}
