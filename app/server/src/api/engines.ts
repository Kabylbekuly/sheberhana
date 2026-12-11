import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import { EngineInfoSchema, EnginePingResultSchema, EnginePingSchema, connectionAllowed, engineProvider } from "@sheberhana/shared";
import type { EngineInfo, EnginePingResult } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getModelByKey } from "../db/agents.ts";
import { cliStatus } from "../engines/cli-versions.ts";
import { pingEngine } from "../engines/ping.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { parseBody } from "./errors.ts";

export interface EnginesDeps {
  db: DatabaseSync;
  engines: Record<string, EngineAdapter>;
  pingTimeoutMs?: number;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEngines(app, { db: ctx.db, engines: ctx.engines });
}

export function registerEngines(app: FastifyInstance, { db, engines, pingTimeoutMs }: EnginesDeps): void {
  async function info(name: string): Promise<EngineInfo> {
    const adapter = engines[name]!;
    if (!adapter.probe) return { name, installed: true, message: "установка не проверяется" };
    const p = await adapter.probe();
    const out: EngineInfo = { name, installed: p.installed };
    if (p.version !== undefined) out.version = p.version;
    if (p.message !== undefined) out.message = p.message;
    if (p.installed && p.version !== undefined) {
      const s = cliStatus(db, name, { installed: true, version: p.version });
      if (s) {
        out.required_version = s.required;
        out.outdated = true;
        if (s.update_command !== null) out.update_command = s.update_command;
      }
    }
    return out;
  }

  app.get("/api/engines", async () => {
    const names = Object.keys(engines).sort();
    return (await Promise.all(names.map(info))).map((e) => EngineInfoSchema.parse(e));
  });

  app.post<{ Params: { name: string } }>("/api/engines/:name/ping", async (req) => {
    const name = req.params.name;
    if (!Object.hasOwn(engines, name)) throw new BoardError("not_found", `Движок ${name} не найден`);
    const adapter = engines[name]!;
    const { model } = parseBody(EnginePingSchema, req.body ?? {});
    const base = { name, ...(model !== undefined ? { model } : {}) };
    if (model !== undefined) {
      const m = getModelByKey(db, engineProvider(name), model);
      if (!m) throw new BoardError("bad_request", `модели ${model} нет в каталоге для движка ${name}`);
      const deny = connectionAllowed(m.connection, name, model);
      if (deny) {
        const r: EnginePingResult = { ...base, ok: false, message: deny, seconds: 0 };
        return EnginePingResultSchema.parse(r);
      }
    }
    const i = await info(name);
    if (!i.installed) {
      const r: EnginePingResult = { ...base, ok: false, message: i.message ?? `движок ${name} не установлен`, seconds: 0 };
      return EnginePingResultSchema.parse(r);
    }
    const r = await pingEngine(adapter, {
      ...(model !== undefined ? { model } : {}),
      ...(pingTimeoutMs !== undefined ? { timeoutMs: pingTimeoutMs } : {}),
    });
    return EnginePingResultSchema.parse(r);
  });
}
