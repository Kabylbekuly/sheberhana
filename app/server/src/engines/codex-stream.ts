import type { EngineEvent } from "@sheberhana/shared";
import { unwrapShell } from "./tool-text.ts";

type Usage = Extract<EngineEvent, { type: "usage" }>;


export function num(x: unknown): number {
  const n = Math.trunc(Number(x ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export type Json = Record<string, unknown>;
const obj = (x: unknown): Json => (x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {});
const str = (x: unknown): string => (typeof x === "string" ? x : "");

/**
 * `usage` из turn.completed → расход. Цены нет — 0, сервис считает по каталогу.
 * Допущения (живой вывод не говорит, что во что входит, — как у API OpenAI):
 * - `input_tokens` — весь вход вместе с кэшем, поэтому вход = input_tokens − cached_input_tokens;
 * - `cache_write_input_tokens` тоже часть `input_tokens`: отдельно в cache_write не пишем (иначе посчитаем дважды);
 * - `reasoning_output_tokens` уже входит в `output_tokens`: выход = output_tokens.
 */
export function parseCodexUsage(u: Json, extra: { status?: string; turns?: number; model?: string } = {}): Usage {
  const cached = num(u.cached_input_tokens);
  return {
    type: "usage",
    status: extra.status ?? "ok",
    turns: extra.turns ?? 0,
    input: Math.max(0, num(u.input_tokens) - cached),
    output: num(u.output_tokens),
    cache_read: cached,
    cache_write: 0,
    cost_usd: 0,
    model: extra.model ?? "",
  };
}



const short = (s: string) => s.slice(0, 200);

/** Описание инструмента для `step`; null — не шаг. */
function itemStep(item: Json): { tool: string; text: string } | null {
  switch (item.type) {
    case "command_execution": {
      const c = item.command;
      const cmd = Array.isArray(c) ? c.map(String).join(" ") : str(c);
      return { tool: "shell", text: short(unwrapShell(cmd)) };
    }
    case "file_change": {
      const changes = Array.isArray(item.changes) ? item.changes.map(obj) : [];
      const text = changes.map((ch) => `${str(ch.kind) || "edit"} ${str(ch.path)}`.trim()).join(", ");
      return { tool: "file_change", text: short(text) };
    }
    case "mcp_tool_call":
      return { tool: "mcp", text: short([str(item.server), str(item.tool)].filter(Boolean).join(".")) };
    case "web_search":
      return { tool: "web_search", text: short(str(item.query)) };
    default:
      return null;
  }
}

/** Разбор потока построчно. Мусорная строка уходит как `text`, неизвестный тип пропускается. */
export class CodexStream {
  /** Был ли после ответа модели результат инструмента — тогда следующий ответ считается новым ходом. */
  private fresh = true;
  private started = new Set<string>();
  turns = 0;
  usage: Json | null = null;
  /** Идентификатор сессии из thread.started. */
  threadId = "";
  /** Фатальная ошибка: turn.failed или error верхнего уровня. */
  failure = "";
  /** Последнее предупреждение (item error) — для сообщения при ненулевом коде. */
  lastWarning = "";

  private turn(): void {
    if (this.fresh) this.turns++;
    this.fresh = false;
  }

  line(line: string): EngineEvent[] {
    const out: EngineEvent[] = [];
    if (line.trim() === "") return out;
    let d: unknown;
    try {
      d = JSON.parse(line);
    } catch {
      out.push({ type: "text", text: line });
      return out;
    }
    const o = obj(d);
    switch (o.type) {
      case "item.started":
      case "item.completed": {
        const item = obj(o.item);
        const id = str(item.id);
        if (item.type === "agent_message") {
          if (o.type !== "item.completed") break;
          this.turn();
          const text = str(item.text);
          if (text.trim() !== "") out.push({ type: "text", text });
          break;
        }
        if (item.type === "error") {
          if (o.type !== "item.completed") break;
          const msg = str(item.message);
          if (msg) {
            this.lastWarning = msg;
            out.push({ type: "step", tool: "предупреждение", text: short(msg) });
          }
          break;
        }
        const step = itemStep(item);
        if (!step) break;
        if (o.type === "item.started") {
          this.turn();
          if (id) this.started.add(id);
          out.push({ type: "step", ...step });
        } else {
          // шаг без item.started (например, file_change) показываем по завершении
          if (!id || !this.started.has(id)) {
            this.turn();
            out.push({ type: "step", ...step });
          }
          this.fresh = true;
        }
        break;
      }
      case "thread.started":
        this.threadId = str(o.thread_id);
        break;
      case "turn.completed":
        this.usage = obj(o.usage);
        break;
      case "turn.failed": {
        const msg = str(obj(o.error).message) || "turn.failed";
        this.failure = msg;
        out.push({ type: "text", text: `[codex] ошибка: ${msg}` });
        break;
      }
      case "error": {
        const msg = str(o.message) || "ошибка codex";
        this.failure = msg;
        out.push({ type: "text", text: `[codex] ошибка: ${msg}` });
        break;
      }
      default:
        break;
    }
    return out;
  }
}

