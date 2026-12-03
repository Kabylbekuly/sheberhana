import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { ApiContext } from "./context.ts";
import { actorOf } from "./users.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { setGitPreflight } from "../git/exec.ts";
import { createGitGuard, type GuardView } from "../git/guard.ts";

// Сторож настройки git проекта (SPR-62-SERVER-GIT_HARDEN): GET /api/projects/:pid/git-guard — доверенный и текущий
// наборы опасных ключей и разница; POST …/accept — запомнить текущий набор доверенным. Только владелец с машины:
// телефону, человеку со своим входом, агенту и ключу MCP — 403 (агент не должен подтверждать то, что сам подложил).
// В списках телефона (token.ts) маршрута нет — закрыт намеренно.

/** Подключение из папки api/ (app.ts): маршрут и сторож для git сервиса — с базой этого сервиса. */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerGitGuard(app, { db: ctx.db });
  const off = setGitPreflight(createGitGuard(ctx.db).check);
  app.addHook("onClose", async () => off());
}

export function registerGitGuard(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;
  const guard = createGitGuard(db);

  function requireOwner(req: FastifyRequest): void {
    if (actorOf(req, db).kind !== "owner") throw new BoardError("forbidden", "доверенную настройку git смотрит и подтверждает только владелец с машины");
  }

  function project(raw: string) {
    const id = Number(raw);
    const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return p;
  }

  async function safely(fn: () => Promise<GuardView>): Promise<GuardView> {
    try {
      return await fn();
    } catch (e) {
      throw new BoardError("conflict", e instanceof Error ? e.message : String(e));
    }
  }

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/git-guard", async (req): Promise<GuardView> => {
    requireOwner(req);
    const p = project(req.params.pid);
    return safely(() => guard.view(p.id, p.path));
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/git-guard/accept", async (req): Promise<GuardView> => {
    requireOwner(req);
    const p = project(req.params.pid);
    return safely(() => guard.accept(p.id, p.path));
  });
}
