import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { AcceptDiscussionSchema, DropDiscussionSchema, ReworkDiscussionSchema, topicCode } from "@sheberhana/shared";
import type { Plan, Room, RoomTopic, Topic } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import type { BoardErrorCode } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import { ensureProjectRoom, getTopicByNum } from "../db/rooms.ts";
import { DbError } from "../db/tx.ts";
import { emitter } from "../rooms/discussion.ts";
import { acceptDiscussion, dropDiscussion, reworkDiscussion } from "../rooms/discussion-outcome.ts";
import { parseBody } from "./errors.ts";
import { isTopicAuthor, roomActor } from "./rooms.ts";

// Обсуждение в чате команды (docs/TEAM-CHAT.md, «Вывод»): «Принять», «Доработать», «Отложить».
// Действует вошедший (roomActor из api/rooms.ts); вывод принимает, отправляет на доработку и снимает автор темы
// или владелец (docs/TEAM-CHAT.md, как кнопки в Telegram), остальным — 403. Агентам этих маршрутов нет —
// у агента нет действия accept, его ход с таким действием отклоняется (rooms/agent-actions.ts).

const DB_CODES: Record<string, BoardErrorCode> = {
  invalid: "bad_request",
  not_found: "not_found",
  forbidden: "forbidden",
  bad_move: "conflict",
  conflict: "conflict",
};

async function fromDb<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DbError) throw new BoardError(DB_CODES[err.code] ?? "bad_request", err.message);
    throw err;
  }
}

export interface RoomsDiscussionDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Быстрая задача техлиду (planner.startQuickTask); нет — «Принять» с next=tasks отвечает 409. */
  startQuickTask?: ((projectId: number, data: { text: string }) => Promise<Plan>) | undefined;
  /** Запуск раундов оркестра после «Принять» с next=orchestra. */
  startOrchestra?: ((orchestraId: number) => void) | undefined;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { planner, orchestraRunner } = ctx;
  registerRoomsDiscussion(app, {
    db: ctx.db,
    bus: ctx.bus,
    ...(planner ? { startQuickTask: (pid: number, data: { text: string }) => planner.startQuickTask(pid, data) } : {}),
    ...(orchestraRunner ? { startOrchestra: (id: number) => orchestraRunner.start(id) } : {}),
  });
}

export function registerRoomsDiscussion(app: FastifyInstance, deps: RoomsDiscussionDeps): void {
  const { db, bus } = deps;

  function roomOf(raw: string): Room {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return ensureProjectRoom(db, project.id, project.name, nowSecond());
  }

  function topicOf(room: Room, raw: string): Topic {
    const num = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const t = Number.isSafeInteger(num) && num > 0 ? getTopicByNum(db, room.id, num) : undefined;
    if (!t) throw new BoardError("not_found", `Темы №${raw} нет в чате проекта`);
    if (t.kind !== "discussion") throw new BoardError("conflict", `${topicCode(t)} — не обсуждение`);
    return t;
  }

  /** После шага: тема и новые сообщения темы — на шину (room.topic, room.message). */
  async function act(room: Room, t: Topic, fn: () => Topic | Promise<Topic>): Promise<RoomTopic> {
    const emit = emitter(db, bus, room);
    const mark = emit.lastId(t.id);
    const next = await fromDb(fn);
    emit.since(t.id, mark, [], false);
    return { ...next, code: topicCode(next) };
  }

  /** Ключ действующего, если он автор темы или владелец; иначе 403. */
  function concluder(req: FastifyRequest, room: Room, t: Topic): string {
    const actor = roomActor(req, db);
    if (actor !== "owner" && !isTopicAuthor(db, room.id, actor, t.author))
      throw new BoardError("forbidden", `${topicCode(t)}: вывод принимает, дорабатывает и снимает автор темы или владелец`);
    return actor;
  }

  type P = { Params: { pid: string; num: string } };

  app.post<P>("/api/projects/:pid/room/topics/:num/accept", async (req): Promise<RoomTopic> => {
    const room = roomOf(req.params.pid);
    const t = topicOf(room, req.params.num);
    const actor = concluder(req, room, t);
    const data = parseBody(AcceptDiscussionSchema, req.body ?? {});
    let orchestraId: number | null = null;
    const view = await act(room, t, async () => {
      const res = await acceptDiscussion({ db, startQuickTask: deps.startQuickTask }, t.id, { next: data.next, actor, time: nowSecond() });
      if (res.orchestra) {
        orchestraId = res.orchestra.id;
        bus.emit({ type: "orchestra.changed", project_id: res.orchestra.project_id, orchestra: res.orchestra });
      }
      return res.topic;
    });
    if (orchestraId !== null) deps.startOrchestra?.(orchestraId);
    return view;
  });

  app.post<P>("/api/projects/:pid/room/topics/:num/rework", async (req): Promise<RoomTopic> => {
    const room = roomOf(req.params.pid);
    const t = topicOf(room, req.params.num);
    const actor = concluder(req, room, t);
    const data = parseBody(ReworkDiscussionSchema, req.body);
    return act(room, t, () => reworkDiscussion(db, t.id, { comment: data.comment, actor, time: nowSecond() }));
  });

  app.post<P>("/api/projects/:pid/room/topics/:num/drop", async (req): Promise<RoomTopic> => {
    const room = roomOf(req.params.pid);
    const t = topicOf(room, req.params.num);
    const actor = concluder(req, room, t);
    const data = parseBody(DropDiscussionSchema, req.body);
    return act(room, t, () => dropDiscussion(db, t.id, { reason: data.reason, actor, time: nowSecond() }));
  });
}
