import type { FastifyInstance } from "fastify";
import { FuseResetResultSchema } from "@sheberhana/shared";
import type { FuseResetResult } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import type { AutoStart } from "../runner/autostart.ts";

// Предохранитель очереди проекта (runner/fuse.ts): POST /api/projects/:pid/fuse/reset — «Продолжить» из «Ждёт меня»:
// снять предохранитель, снять с паузы его задачи, запустить очередь. Маршрута нет в списках людей и телефона —
// только владелец (токен, кука сайта): снять общий стоп очереди — его решение.

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerFuse(app, { db: ctx.db, autoStart: ctx.autoStart });
}

export function registerFuse(app: FastifyInstance, opts: { db: ApiContext["db"]; autoStart: Pick<AutoStart, "resetFuse"> }): void {
  app.post<{ Params: { pid: string } }>("/api/projects/:pid/fuse/reset", async (req): Promise<FuseResetResult> => {
    const id = Number(req.params.pid);
    if (!Number.isSafeInteger(id) || !getProject(opts.db, id)) throw new BoardError("not_found", `Проект ${req.params.pid} не найден`);
    return FuseResetResultSchema.parse(opts.autoStart.resetFuse(id));
  });
}
