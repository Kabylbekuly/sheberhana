import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import { startDocFollow } from "../workdoc/follow.ts";

// Итог быстрых задач из рабочих документов (SPR-54-SERVER-WORK_DOC_FOLLOW): наблюдатель шины стартует вместе с сервисом,
// как api/rooms-agents.ts. Маршрутов нет. Без планировщика (не задана папка планов) быстрых задач нет — ничего не запускается.

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus, board, planner } = ctx;
  if (!planner) return;
  const follow = startDocFollow({ db, bus, board, planner });
  // планировщик уже пометил прерванные планы failed до подписки — разрешить связи по статусу плана
  follow.resolveAll().catch((e: unknown) => {
    console.error(`связи рабочих документов не разрешены при старте — ${e instanceof Error ? e.message : String(e)}`);
  });
  app.addHook("onClose", async () => {
    follow.stop();
    await follow.idle();
  });
}
