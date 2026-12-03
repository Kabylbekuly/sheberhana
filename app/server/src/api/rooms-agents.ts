import type { FastifyInstance } from "fastify";
import path from "node:path";
import type { ApiContext } from "./context.ts";
import { roomAgentTurn } from "../rooms/agent.ts";
import type { RoomAgentDeps } from "../rooms/agent.ts";
import { discussionRun } from "../rooms/discussion.ts";
import { startDiscussionFlow } from "../rooms/discussion-flow.ts";
import { caseActionsFor } from "../rooms/case-agent.ts";
import { startRoomDispatcher } from "../rooms/dispatch.ts";
import { ASSIGN_AGENT_ACTIONS } from "../rooms/assign.ts";

// Агенты чата команды и ход обсуждений: диспетчер слушает шину (room.message, room.topic) и зовёт дежурного агента роли.
// Запускается вместе с сервисом, как наблюдатель обращений (api/rooms-case.ts). Нужны папка планов
// (рядом с ней — рабочие папки ходов) и хотя бы один движок — как у раундов оркестра.

/** Общие зависимости хода агента чата; нет папки планов или движков — undefined (агенты не запускаются). */
export function roomAgentBase(ctx: ApiContext): RoomAgentDeps | undefined {
  const { db, bus, board, engines, plansDir, logsDir } = ctx;
  if (!plansDir || Object.keys(engines).length === 0) return undefined;
  return {
    db,
    bus,
    dir: path.join(path.dirname(plansDir), "rooms"),
    ...(logsDir ? { logsDir } : {}),
    cases: caseActionsFor({ db, board }),
    engineFor: (agent) => {
      const adapter = engines[agent.engine];
      if (!adapter) throw new Error(`движка ${agent.engine} нет в сервисе`);
      return { adapter, engine: agent.engine, ...(agent.model ? { model: agent.model } : {}) };
    },
    // раскладка по эскалации: техлид предлагает пункты (SPR-46-SERVER-LEAD_ASSIGN)
    extraActions: ASSIGN_AGENT_ACTIONS,
  };
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, bus } = ctx;
  const base = roomAgentBase(ctx);
  if (!base) return;
  const dispatcher = startRoomDispatcher({
    db,
    bus,
    run: (call) =>
      roomAgentTurn(base, { room_id: call.room_id, topic_id: call.topic_id, role: call.role, agent_id: call.agent_id, reason: call.reason }),
  });
  // обсуждения: ведущий-модератор и раунды (SPR-43-SERVER-DISCUSSION_FLOW); после перезапуска — продолжить начатые
  // уведомление о выводе отправляет notifier по своим правилам (rooms/attention-notify.ts), здесь — не дублировать
  const discussions = startDiscussionFlow({ db, bus, run: discussionRun(base), notifyOwner: () => {} });
  discussions.resumeAll();
  app.addHook("onClose", async () => {
    dispatcher.stop();
    discussions.stop();
  });
}
