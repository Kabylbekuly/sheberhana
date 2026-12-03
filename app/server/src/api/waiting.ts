import type { FastifyInstance } from "fastify";
import { BoardError } from "../core/errors.ts";
import { getAuditMeta } from "../core/audit.ts";
import { hideMachine, projectWaiting } from "../overview/waiting.ts";
import type { ApiContext } from "./context.ts";
import { PHONE_ACTOR } from "./pair.ts";

// GET /api/projects/:pid/waiting — почему новые задачи не стартуют и загрузка (исполнители, движки, проверки, память).
// Только чтение. Телефону маршрут открыт (нет в PHONE_READ_DENY) — причины по задачам и исполнители, как доска;
// данные машины (движки, их занятость и пределы, память, процессор) телефону закрыты, как /api/engines: hideMachine.

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, pool } = ctx;
  app.get<{ Params: { pid: string } }>("/api/projects/:pid/waiting", async (req) => {
    const raw = req.params.pid;
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const res = Number.isSafeInteger(id) ? projectWaiting(db, pool, id) : undefined;
    if (!res) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return getAuditMeta(req)?.actor === PHONE_ACTOR ? hideMachine(res) : res;
  });
}
