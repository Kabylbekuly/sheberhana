import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";
import { roomAgentBase } from "./rooms-agents.ts";
import { actorOf } from "./users.ts";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom } from "../db/rooms.ts";
import { roomAgentTurn } from "../rooms/agent.ts";
import { dutyAgent } from "../rooms/dispatch.ts";
import { setTesterEnabled, startTester, testerEnabled } from "../rooms/tester.ts";

// Агент-тестировщик чата команды (SPR-50-SERVER-ROOM_TESTER_AGENT), настройка — только владельцу:
//  - GET /api/projects/:pid/room/tester — { enabled, agent } (agent — дежурный агент роли tester или null);
//  - PUT /api/projects/:pid/room/tester { enabled } — включить или выключить (по умолчанию выключено).
// Здесь же наблюдатель: обращение ушло в retest → ход тестировщика (rooms/tester.ts) на тех же зависимостях,
// что ход агента чата (api/rooms-agents.ts); нет движков или папки планов — наблюдатель не запускается.
// Участник со входом получает 403 ещё в общем хуке доступа (маршрута нет в списке «разрешено человеку»).

const PutBodySchema = z.object({ enabled: z.boolean() }).strict();

type P = { Params: { pid: string } };

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoomTester(app, { db: ctx.db });
  const base = roomAgentBase(ctx);
  if (!base) return;
  const watch = startTester({
    db: ctx.db,
    bus: ctx.bus,
    filesDir: ctx.filesDir,
    log: (m) => app.log.warn(m),
    turn: (call, extra) =>
      roomAgentTurn({ ...base, extraActions: [...(base.extraActions ?? []), ...extra.extraActions], threadSections: extra.threadSections }, call),
  });
  app.addHook("onClose", async () => {
    watch.stop();
    await watch.idle();
  });
}

export function registerRoomTester(app: FastifyInstance, deps: { db: DatabaseSync; now?: () => Date }): void {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());

  function access(req: FastifyRequest, raw: string) {
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(pid) ? getProject(db, pid) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    const actor = actorOf(req, db);
    if (actor.kind !== "owner" && actor.kind !== "phone") throw new BoardError("forbidden", "тестировщика чата настраивает только владелец");
    return { project, room: ensureProjectRoom(db, project.id, project.name, nowSecond(now())) };
  }

  const view = (roomId: number) => {
    const duty = dutyAgent(db, roomId, "tester");
    const agent = duty?.agent_id != null ? getAgent(db, duty.agent_id) : undefined;
    return { enabled: testerEnabled(db, roomId), agent: agent ? { id: agent.id, name: agent.name } : null };
  };

  app.get<P>("/api/projects/:pid/room/tester", async (req) => view(access(req, req.params.pid).room.id));

  app.put<P>("/api/projects/:pid/room/tester", async (req) => {
    const { project, room } = access(req, req.params.pid);
    const body = parseBody(PutBodySchema, req.body ?? {});
    setTesterEnabled(db, room.id, body.enabled);
    setAuditMeta(req, { action: "room.tester", target: `project:${project.id}`, details: { enabled: body.enabled } });
    return view(room.id);
  });
}
