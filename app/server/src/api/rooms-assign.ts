import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ApplySplitBodySchema, DutyShiftBodySchema, MemberRoleSchema, OWNER_USER_ID, RoomMemberSchema, SplitResultSchema, SplitViewSchema } from "@sheberhana/shared";
import type { Project, Room, Topic } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { setAuditMeta } from "../core/audit.ts";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import type { BoardErrorCode } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom, getTopicByNum } from "../db/rooms.ts";
import { DbError } from "../db/tx.ts";
import { getUser } from "../db/users.ts";
import { roomAgentTurn } from "../rooms/agent.ts";
import { applySplit, latestSplit } from "../rooms/assign.ts";
import { emitCaseChanges, lastMessageId } from "../rooms/case-watch.ts";
import { addShift, dutyChain, listDuty, membersOnDuty, removeShift } from "../rooms/duty.ts";
import { startDutyWatch } from "../rooms/duty-watch.ts";
import { roomAgentBase } from "./rooms-agents.ts";
import { topicView } from "./rooms.ts";
import { actorOf } from "./users.ts";
import { parseBody } from "./errors.ts";

// Раскладка по эскалации и дежурства (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-LEAD_ASSIGN):
//  - GET  …/room/topics/:num/split — последнее предложение раскладки техлида и можно ли мне распределять;
//  - POST …/room/topics/:num/split — «Распределить» (лид комнаты или владелец): задачи по пунктам, тема → fixing;
//  - GET  …/room/duty — график, кто дежурит сейчас и кого звать по ролям; POST/DELETE …/room/duty[/:id] — смены.
// Здесь же запускается наблюдатель дежурств (rooms/duty-watch.ts).

// Схемы тел и ответов — в общем пакете (shared/src/room-assign.ts); здесь реэкспорт для прежних импортов.
export { SplitViewSchema, SplitResultSchema };

const DB_CODES: Record<string, BoardErrorCode> = {
  invalid: "bad_request",
  not_found: "not_found",
  forbidden: "forbidden",
  bad_move: "conflict",
  conflict: "conflict",
};

function fromDb<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DbError) throw new BoardError(DB_CODES[err.code] ?? "bad_request", err.message);
    if (err instanceof z.ZodError) throw new BoardError("bad_request", err.issues[0]?.message ?? "неверные поля");
    throw err;
  }
}

function projectOf(db: DatabaseSync, raw: string): Project {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
  if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return p;
}

type Row = Record<string, unknown>;

/**
 * Кто распределяет: ключ участника комнаты (owner или имя лида) или null — нельзя.
 * Владелец сервиса и его телефон — owner; вошедший человек — если он лид комнаты (участник-человек с ролью lead
 * и его user_id) или владелец проекта. Агенты и MCP — нельзя.
 */
export function splitActor(req: FastifyRequest, db: DatabaseSync, project: Project, room: Room): string | null {
  const a = actorOf(req, db);
  if (a.kind === "owner" || a.kind === "phone") return "owner";
  if (a.kind !== "user" || a.user_id === undefined) return null;
  const u = getUser(db, a.user_id);
  if (!u || u.disabled) return null;
  if (u.id === OWNER_USER_ID) return "owner";
  const member = db.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").get(project.id, u.id) as Row | undefined;
  if (!member || member.role === "viewer") return null;
  const lead = db
    .prepare("SELECT name FROM room_members WHERE room_id = ? AND user_id = ? AND kind = 'human' AND role IN ('lead', 'owner') ORDER BY id LIMIT 1")
    .get(room.id, u.id) as Row | undefined;
  if (lead) return String(lead.name);
  if (member.role === "owner") {
    const any = db.prepare("SELECT name FROM room_members WHERE room_id = ? AND user_id = ? AND kind = 'human' ORDER BY id LIMIT 1").get(room.id, u.id) as Row | undefined;
    return any ? String(any.name) : "owner";
  }
  return null;
}

/** Управлять графиком дежурств — те же, кто распределяет. */
const dutyActor = splitActor;

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRoomAssign(app, { db: ctx.db, bus: ctx.bus, board: ctx.board });
  const base = roomAgentBase(ctx);
  const watch = startDutyWatch({
    db: ctx.db,
    bus: ctx.bus,
    agent: base ? (call) => roomAgentTurn(base, call) : undefined,
  });
  app.addHook("onClose", async () => watch.dispose());
}

export function registerRoomAssign(app: FastifyInstance, deps: { db: DatabaseSync; bus: EventBus; board: Board }): void {
  const { db, bus, board } = deps;
  type P = { Params: { pid: string; num: string } };

  const roomOf = (p: Project) => fromDb(() => ensureProjectRoom(db, p.id, p.name, nowSecond()));
  const topicOf = (room: Room, raw: string): Topic => {
    const num = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const t = Number.isSafeInteger(num) && num > 0 ? getTopicByNum(db, room.id, num) : undefined;
    if (!t) throw new BoardError("not_found", `Темы №${raw} нет в чате проекта`);
    return t;
  };

  app.get<P>("/api/projects/:pid/room/topics/:num/split", async (req) => {
    const p = projectOf(db, req.params.pid);
    const room = roomOf(p);
    const t = topicOf(room, req.params.num);
    const s = latestSplit(db, t.id);
    return SplitViewSchema.parse({
      split: s ? { id: s.id, author: s.author, analysis: s.analysis, items: s.items, status: s.status, created: s.created } : null,
      can_apply: t.kind === "case" && t.status === "escalated" && splitActor(req, db, p, room) !== null,
    });
  });

  app.post<P>("/api/projects/:pid/room/topics/:num/split", async (req, reply) => {
    const p = projectOf(db, req.params.pid);
    const room = roomOf(p);
    const t = topicOf(room, req.params.num);
    const actor = splitActor(req, db, p, room);
    if (actor === null) throw new BoardError("forbidden", "распределять работу может только лид комнаты или владелец");
    const body = parseBody(ApplySplitBodySchema, req.body);
    const since = lastMessageId(db);
    const out = fromDb(() =>
      applySplit({ db, board }, t.id, actor, { items: body.items, publish: body.publish, ...(body.split_id ? { split_id: body.split_id } : {}) }, nowSecond()),
    );
    emitCaseChanges(db, bus, [out.topic], since);
    setAuditMeta(req, { action: "room.split", target: `${p.id}:${t.num}`, details: { tasks: out.tasks.map((x) => x.id) } });
    reply.code(201);
    return SplitResultSchema.parse({
      topic: topicView(out.topic),
      tasks: out.tasks.map((x) => ({ id: x.id, title: x.title, status: x.status, kind: x.kind ?? "ai", assignee_user_id: x.assignee_user_id ?? null })),
    });
  });

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/room/duty", async (req) => {
    const p = projectOf(db, req.params.pid);
    const room = roomOf(p);
    const now = nowSecond();
    const members = membersOnDuty(db, room.id, now);
    const roles = MemberRoleSchema.options.filter((r) => r !== "owner");
    return {
      now,
      shifts: listDuty(db, room.id),
      members: members.map((m) => RoomMemberSchema.parse(m)),
      chain: Object.fromEntries(
        roles.map((r) => [r, dutyChain(db, room.id, r, now).map((c) => (c.kind === "owner" ? { kind: "owner" } : { kind: "member", member_id: c.member.id, why: c.why }))]),
      ),
    };
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/room/duty", async (req, reply) => {
    const p = projectOf(db, req.params.pid);
    const room = roomOf(p);
    if (dutyActor(req, db, p, room) === null) throw new BoardError("forbidden", "график дежурств правит лид комнаты или владелец");
    const body = parseBody(DutyShiftBodySchema, req.body);
    const shift = fromDb(() => addShift(db, { room_id: room.id, role: body.role, member_id: body.member_id, from: body.from, to: body.to ?? null, weekly: body.weekly, time: nowSecond() }));
    setAuditMeta(req, { action: "room.duty", target: String(p.id), details: { add: shift.id } });
    reply.code(201);
    return shift;
  });

  app.delete<{ Params: { pid: string; id: string } }>("/api/projects/:pid/room/duty/:id", async (req) => {
    const p = projectOf(db, req.params.pid);
    const room = roomOf(p);
    if (dutyActor(req, db, p, room) === null) throw new BoardError("forbidden", "график дежурств правит лид комнаты или владелец");
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : NaN;
    if (!Number.isSafeInteger(id) || !removeShift(db, room.id, id)) throw new BoardError("not_found", `смены ${req.params.id} нет в графике`);
    setAuditMeta(req, { action: "room.duty", target: String(p.id), details: { remove: id } });
    return { ok: true };
  });
}
