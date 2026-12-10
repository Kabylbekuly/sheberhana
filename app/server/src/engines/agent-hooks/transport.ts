import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AgentStateUpdateSchema, type AgentStateUpdate } from "@sheberhana/shared";

/**
 * Локальный канал hook-событий агента: один канал — один вызов адаптера. Адрес 127.0.0.1 (порт выбирает ОС) и
 * случайный токен запуска живут только в окружении дочернего процесса; токен владельца не используется.
 * Принимается только нормализованный `AgentStateUpdate`; run_id, prompt, tool input и текст вопроса сервис
 * не принимает (лишние поля — 400), run_id назначает служба по каналу.
 */

/** Предел тела: нормализованное событие — несколько десятков байт. */
export const AGENT_HOOK_BODY_LIMIT = 4 * 1024;

export type AgentHooksChannel = { url: string; token: string; close(): void };

export type StartAgentHooksOptions = {
  onState: (update: AgentStateUpdate) => void;
  signal?: AbortSignal;
};

/** Строгая форма: любое лишнее поле (prompt, run_id…) — отказ, а не молчаливое отбрасывание. */
const StrictUpdateSchema = AgentStateUpdateSchema.strict();

/**
 * Ответы: не POST или неверный `Authorization: Bearer` — 401; тело больше лимита — 413; не JSON или не
 * нормализованное событие — 400 (состояние не меняется); принято — 204. Идентичное прежнему состояние
 * принимается (204), но onState не вызывает. После `close()` и abort запросы не доходят до onState.
 */
export async function startAgentHooks(opts: StartAgentHooksOptions): Promise<AgentHooksChannel> {
  const token = crypto.randomBytes(32).toString("hex");
  const want = Buffer.from(`Bearer ${token}`);
  let closed = false;
  let last: string | null = null;

  const server = http.createServer((req, res) => {
    const reply = (code: number) => {
      res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
      res.end();
    };
    const got = Buffer.from(req.headers.authorization ?? "");
    if (closed || req.method !== "POST" || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      reply(401);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("error", () => {
      chunks.length = 0;
      res.destroy();
    });
    req.on("data", (c: Buffer) => {
      if (tooBig) return;
      size += c.length;
      if (size <= AGENT_HOOK_BODY_LIMIT) {
        chunks.push(c);
        return;
      }
      tooBig = true;
      chunks.length = 0;
    });
    req.on("end", () => {
      if (tooBig) return reply(413);
      if (closed) return reply(401);
      let parsed: AgentStateUpdate;
      try {
        const r = StrictUpdateSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (!r.success) return reply(400);
        parsed = r.data;
      } catch {
        return reply(400);
      }
      const key = `${parsed.source}:${parsed.state}`;
      if (key !== last) {
        last = key;
        try {
          opts.onState({ state: parsed.state, source: parsed.source });
        } catch (e) {
          console.error(`hook агента: сбой обработчика: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      reply(204);
    });
  });

  const close = () => {
    if (closed) return;
    closed = true;
    opts.signal?.removeEventListener("abort", close);
    server.close();
    server.closeAllConnections();
  };

  if (opts.signal?.aborted) throw new Error("канал hook-событий: запуск уже отменён");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
  } catch (e) {
    close();
    throw e;
  }
  opts.signal?.addEventListener("abort", close, { once: true });
  // отмена между проверкой и подпиской
  if (opts.signal?.aborted) close();
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, token, close };
}
