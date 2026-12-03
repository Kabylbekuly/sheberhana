import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EngineEvent, EnginePingResult } from "@sheberhana/shared";
import type { EngineAdapter, EngineJob, EngineSession } from "./types.ts";

export interface PingOptions {
  model?: string;
  timeoutMs?: number;
}

const NO_BOARD = { ok: false, message: "доска недоступна при проверке" };
const stubSession: EngineSession = {
  note: async () => NO_BOARD,
  hold: async () => NO_BOARD,
  done: async () => NO_BOARD,
  approve: async () => NO_BOARD,
  reject: async () => NO_BOARD,
};

/** Как `sheber engines ping`: модели отправляется одно слово, «отвечает» — если расход пришёл со статусом ok. */
export async function pingEngine(
  adapter: EngineAdapter,
  { model, timeoutMs = 120_000 }: PingOptions = {},
): Promise<EnginePingResult> {
  const started = Date.now();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "sheberhana-ping-"));
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const job: EngineJob = {
    role: "lead",
    agent: "ping",
    taskId: null,
    taskFile: null,
    cwd,
    prompt: "Ответь одним словом: ок",
    maxTurns: 2,
    mainBranch: "main",
    allowedCommands: [],
    session: stubSession,
    signal: ac.signal,
    ...(model !== undefined ? { model } : {}),
  };
  let usage: Extract<EngineEvent, { type: "usage" }> | undefined;
  let end: Extract<EngineEvent, { type: "end" }> | undefined;
  try {
    const it = adapter.run(job)[Symbol.asyncIterator]();
    // адаптер, который не реагирует на отмену, не должен держать проверку дольше таймаута
    const aborted = new Promise<"abort">((resolve) =>
      ac.signal.addEventListener("abort", () => resolve("abort"), { once: true }),
    );
    let finished = false;
    try {
      for (;;) {
        const r = await Promise.race([it.next(), aborted]);
        if (r === "abort") break;
        if (r.done) {
          finished = true;
          break;
        }
        if (r.value.type === "usage") usage = r.value;
        else if (r.value.type === "end") {
          end = r.value;
          break;
        }
      }
    } finally {
      // закрыть адаптер (освободить его ресурсы); при зависшем адаптере не ждать
      if (!finished) {
        const closing = Promise.resolve(it.return?.()).catch(() => undefined);
        if (!timedOut) await closing;
      }
    }
  } catch (e) {
    end = { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }

  const out: EnginePingResult = {
    name: adapter.name,
    ok: false,
    message: "",
    seconds: Math.round((Date.now() - started) / 1000),
  };
  if (model !== undefined) out.model = model;
  if (usage) {
    const { type: _type, ...fields } = usage;
    out.usage = fields;
  }
  if (timedOut && !end) {
    out.message = `нет ответа за ${Math.round(timeoutMs / 1000)} с`;
  } else if (usage?.status === "ok" && end?.exit_code === 0) {
    out.ok = true;
    out.message = "отвечает";
  } else {
    const why = end?.error ?? (usage && usage.status !== "ok" ? `статус ${usage.status}` : "движок не ответил");
    out.message = `не отвечает: ${why.slice(0, 220)}`;
  }
  return out;
}
