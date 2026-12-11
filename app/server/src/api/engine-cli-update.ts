import type { FastifyInstance } from "fastify";
import { EngineCliUpdateResultSchema } from "@sheberhana/shared";
import type { EngineCliUpdateResult } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { updateCommand } from "../engines/cli-requirements.ts";
import { cachedCliVersion, refreshCliVersions, resetCliVersions } from "../engines/cli-versions.ts";
import { cliUpdateRunning, updateCli } from "../engines/cli-update.ts";
import type { CliRun } from "../engines/cli-update.ts";
import { engineSessions } from "../runner/capacity.ts";

/** Адаптер antigravity в файле требований записан как agy. */
const REQUIREMENTS_KEY: Record<string, string> = { antigravity: "agy" };

export interface EngineCliUpdateDeps {
  run?: CliRun;
  command?: (engine: string) => string | null;
}

/** Подключение из папки api/ (app.ts). Маршрут открыт владельцу (POST, телефону не нужен). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerEngineCliUpdate(app, ctx, {});
}

export function registerEngineCliUpdate(
  app: FastifyInstance,
  ctx: Pick<ApiContext, "db" | "engines" | "pool">,
  deps: EngineCliUpdateDeps,
): void {
  /** Есть ли на движке запуски: занятые сессии или живые исполнители с агентом этого движка. */
  function busy(engine: string): boolean {
    if (engineSessions(engine) > 0) return true;
    const stmt = ctx.db.prepare("SELECT engine FROM agents WHERE id = ?");
    return ctx.pool.listAll().some((r) => {
      if (r.agent_id === undefined) return false;
      return String(stmt.get(r.agent_id)?.engine ?? "") === engine;
    });
  }

  app.post<{ Params: { name: string } }>("/api/engines/:name/update-cli", async (req) => {
    const name = req.params.name;
    if (!Object.hasOwn(ctx.engines, name)) throw new BoardError("not_found", `Движок ${name} не найден`);
    const command = deps.command ? deps.command(name) : updateCommand(REQUIREMENTS_KEY[name] ?? name);
    if (command === null) throw new BoardError("bad_request", `для движка ${name} команда обновления не задана`);
    if (cliUpdateRunning(name)) throw new BoardError("conflict", `обновление движка ${name} уже идёт`);
    if (busy(name)) throw new BoardError("conflict", `на движке ${name} есть запущенные агенты: обновление отложено`);
    const r = await updateCli(name, { command, busy: false, ...(deps.run ? { run: deps.run } : {}) });
    resetCliVersions(name);
    const out: EngineCliUpdateResult = { name, ok: r.ok, message: r.message };
    if (r.ok) {
      await refreshCliVersions({ [name]: ctx.engines[name]! });
      const v = cachedCliVersion(name)?.version;
      if (v !== undefined) out.version = v;
    }
    return EngineCliUpdateResultSchema.parse(out);
  });
}
