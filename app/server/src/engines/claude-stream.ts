import type { EngineEvent, LimitWindow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import type { EngineDenial } from "./types.ts";

/** Разбор потока `claude -p --output-format stream-json`: строки → события, расход, окна лимита. */

type Usage = Extract<EngineEvent, { type: "usage" }>;
export type Json = Record<string, unknown>;

function num(x: unknown): number {
  const n = Math.trunc(Number(x ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export const obj = (x: unknown): Json => (x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {});
const str = (x: unknown): string => (typeof x === "string" ? x : "");

/** Строка `result` → расход по правилам parse.py, текст об отказах в правах (если были) и сами отказы структурно. */
export function parseResult(d: Json): { usage: Usage; denials: string | null; denied: EngineDenial[] } {
  const us = obj(d.usage);
  const cost = Number(d.total_cost_usd ?? 0);
  const usage: Usage = {
    type: "usage",
    status: d.subtype === "success" && !d.is_error ? "ok" : String(d.subtype || "error"),
    turns: num(d.num_turns),
    input: num(us.input_tokens),
    output: num(us.output_tokens),
    cache_read: num(us.cache_read_input_tokens),
    cache_write: num(us.cache_creation_input_tokens),
    cost_usd: Number.isFinite(cost) && cost > 0 ? cost : 0,
    model: Object.keys(obj(d.modelUsage)).join(","),
  };
  const raw = Array.isArray(d.permission_denials) ? d.permission_denials : [];
  const denied: EngineDenial[] = raw.map((x) => {
    const o = obj(x);
    const command = obj(o.tool_input).command;
    const tool = typeof o.tool_name === "string" ? o.tool_name : "";
    return typeof command === "string" && command.trim() !== "" ? { tool, command } : { tool };
  });
  let denials: string | null = null;
  if (denied.length > 0) {
    const names = denied.map((x) => String(x.command || x.tool).slice(0, 120));
    denials = `[sheberhana] движок отказал модели в ${denied.length} действиях: ${names.slice(0, 8).join("; ")}`;
  }
  return { usage, denials, denied };
}

/**
 * Расход нескольких ходов одного процесса (живая сессия, `--input-format stream-json`): у каждой строки result свой
 * `usage` (за ход) — токены и ходы складываются; `total_cost_usd` и `modelUsage` — нарастающим итогом за процесс,
 * поэтому стоимость и модели — из последней строки. Статус — последнего хода.
 */
export function sumTurnUsage(turns: readonly Usage[]): Usage {
  const last = turns[turns.length - 1]!;
  const sum: Usage = { ...last, turns: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
  for (const u of turns) {
    sum.turns += u.turns;
    sum.input += u.input;
    sum.output += u.output;
    sum.cache_read += u.cache_read;
    sum.cache_write += u.cache_write;
  }
  return sum;
}

/** Расход одного сообщения модели (`message.usage` строки assistant). */
export interface MessageUsage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

/**
 * Расход по сообщениям вместо пустого расхода строки result. Qwen Code (qwen.ts) пишет в result нули, а токены —
 * в `message.usage` последнего куска каждого сообщения. Claude заполняет result сам: непустой расход не трогается.
 */
export function withMessageUsage(usage: Usage, messages: ReadonlyMap<string, MessageUsage>): Usage {
  if (usage.input + usage.output + usage.cache_read + usage.cache_write > 0 || messages.size === 0) return usage;
  const sum = { ...usage };
  for (const m of messages.values()) {
    sum.input += m.input;
    sum.output += m.output;
    sum.cache_read += m.cache_read;
    sum.cache_write += m.cache_write;
  }
  return sum;
}

/**
 * Событие `rate_limit_event` → окна из `unifiedWindows` (utilization 0..1, resetsAt — unix-секунды → местное время).
 * Битые окна пропускаются молча; годных нет — пустой список.
 */
export function parseLimitWindows(d: Json): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const [name, v] of Object.entries(obj(obj(d.rate_limit_info).unifiedWindows))) {
    const w = obj(v);
    const utilization = w.utilization;
    const resets = w.resetsAt;
    if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) continue;
    if (typeof resets !== "number" || !Number.isFinite(resets) || resets <= 0) continue;
    windows.push({ window: name, utilization, resets_at: nowSecond(new Date(resets * 1000)) });
  }
  return windows;
}

function extraField(name: string, val: unknown): string | null {
  if (typeof val === "number" && Number.isFinite(val)) return `${name}=${val}`;
  if (typeof val === "string" && val !== "") return `${name}=${val.slice(0, 120)}`;
  return null;
}

/** Подпись вызова инструмента для сравнения повторов (Read с offset/limit, Grep/Glob с областью поиска). */
function stepKey(tool: string, input: Json, text: string): string | undefined {
  const extras: string[] = [];
  let base = text;
  if (tool === "Read") {
    if (typeof input.file_path === "string" && input.file_path !== "") base = input.file_path.slice(0, 400);
    for (const k of ["offset", "limit", "pages"] as const) {
      const f = extraField(k, input[k]);
      if (f) extras.push(f);
    }
  } else if (tool === "Grep") {
    for (const k of ["path", "glob", "type", "output_mode", "offset", "head_limit"] as const) {
      const f = extraField(k, input[k]);
      if (f) extras.push(f);
    }
  } else if (tool === "Glob") {
    const f = extraField("path", input.path);
    if (f) extras.push(f);
  }
  const key = [base, ...extras].filter(Boolean).join(" ");
  return key !== text ? key : undefined;
}

/**
 * Одна строка потока → события (кроме result, окон лимита и session_id: их разбирает вызывающий).
 * `message` — непустой расход сообщения assistant по его id (кусков одного сообщения несколько, расход — в последнем).
 */
export function parseLine(line: string): {
  events: EngineEvent[];
  result?: Json;
  limits?: LimitWindow[];
  sessionId?: string;
  message?: { id: string; usage: MessageUsage };
  /** Вызовы инструментов строки: id вызова → инструмент и подпись шага (key ?? text), для сопоставления ответов. */
  calls?: { id: string; tool: string; sig: string }[];
  /** Ответы инструментов (строка user с tool_result): id вызова, ошибка, текст. */
  answers?: { id: string; error: boolean; text: string }[];
} {
  if (line.trim() === "") return { events: [] };
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return { events: [{ type: "text", text: line }] };
  }
  const o = obj(d);
  if (o.type === "result") return { events: [], result: o, ...(typeof o.session_id === "string" && o.session_id !== "" ? { sessionId: o.session_id } : {}) };
  if (o.type === "system" && typeof o.session_id === "string" && o.session_id !== "") return { events: [], sessionId: o.session_id };
  if (o.type === "rate_limit_event") {
    const limits = parseLimitWindows(o);
    return limits.length > 0 ? { events: [], limits } : { events: [] };
  }
  if (o.type === "user") {
    const answers = toolAnswers(obj(o.message).content);
    return answers.length > 0 ? { events: [], answers } : { events: [] };
  }
  if (o.type !== "assistant") return { events: [] };
  const content = obj(o.message).content;
  const events: EngineEvent[] = [];
  const calls: { id: string; tool: string; sig: string }[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    const c = obj(item);
    if (c.type === "text" && typeof c.text === "string" && c.text !== "") {
      events.push({ type: "text", text: c.text });
    } else if (c.type === "tool_use") {
      const tool = String(c.name ?? "");
      const input = obj(c.input);
      const text = String(input.command ?? input.file_path ?? input.pattern ?? "").slice(0, 200);
      const key = stepKey(tool, input, text);
      events.push(key !== undefined ? { type: "step", tool, text, key } : { type: "step", tool, text });
      if (typeof c.id === "string" && c.id !== "") calls.push({ id: c.id, tool, sig: key ?? text });
    }
  }
  const msg = obj(o.message);
  const us = obj(msg.usage);
  const usage: MessageUsage = {
    input: num(us.input_tokens),
    output: num(us.output_tokens),
    cache_read: num(us.cache_read_input_tokens),
    cache_write: num(us.cache_creation_input_tokens),
  };
  const id = typeof msg.id === "string" ? msg.id : "";
  const withCalls = calls.length > 0 ? { calls } : {};
  if (id !== "" && usage.input + usage.output + usage.cache_read + usage.cache_write > 0) return { events, message: { id, usage }, ...withCalls };
  return { events, ...withCalls };
}

/** Ответы tool_result из строки user: текст (строка или куски text), признак ошибки. */
function toolAnswers(content: unknown): { id: string; error: boolean; text: string }[] {
  const out: { id: string; error: boolean; text: string }[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    const c = obj(item);
    if (c.type !== "tool_result" || typeof c.tool_use_id !== "string") continue;
    const parts = Array.isArray(c.content) ? c.content.map((p) => str(obj(p).text)) : [str(c.content)];
    out.push({ id: c.tool_use_id, error: c.is_error === true, text: parts.join("\n") });
  }
  return out;
}
