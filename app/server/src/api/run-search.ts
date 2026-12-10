import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { RunSearchQuerySchema } from "@sheberhana/shared";
import type { RunSearchResult } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { indexStats, searchRunDocs } from "../db/run-search.ts";
import type { ApiContext } from "./context.ts";

// GET /api/projects/:pid/search/runs?q=…&limit=…&kind=run|task — поиск по прошлым запускам и итогам задач.
// Только чтение. Маршрут открыт телефону намеренно (его нет в PHONE_READ_DENY в token.ts): как журнал и итоги задач,
// он отдаёт то, что уже видно на доске; данные машины (движки, модели) в ответ не входят.

/** Подключение из папки api/ (autoload). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRunSearch(app, { db: ctx.db });
}

export function registerRunSearch(app: FastifyInstance, deps: { db: DatabaseSync }): void {
  const { db } = deps;

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/search/runs", async (req): Promise<RunSearchResult> => {
    const raw = req.params.pid;
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);

    const parsed = RunSearchQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => `${i.path.join(".") || "запрос"}: ${i.message}`).join("; ");
      throw new BoardError("bad_request", `Неверные параметры поиска — ${fields}`);
    }
    const { q, limit, kind } = parsed.data;

    const { hits, total } = searchRunDocs(db, id, { q, limit, ...(kind ? { kind } : {}) });
    const { indexed } = indexStats(db, id);
    const pending = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM runs r
           WHERE r.project_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM run_docs d WHERE d.project_id = r.project_id AND d.kind = 'run' AND d.ref = CAST(r.id AS TEXT)
             )`,
        )
        .get(id) as { n: number }
    ).n;
    return { hits, total, indexed, pending };
  });
}
