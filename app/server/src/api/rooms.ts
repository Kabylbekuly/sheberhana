import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  CreateRoomProposalSchema,
  CreateRoomTopicSchema,
  LinkRoomTopicSchema,
  MoveRoomTopicSchema,
  PostRoomMessageSchema,
  ROOM_PAGE_MAX,
  RoomVoteSchema,
  SetRoomLimitsSchema,
  SetRoomMembersSchema,
  TopicKindSchema,
  TopicStatusSchema,
  topicCode,
} from "@sheberhana/shared";
import type {
  Proposal,
  ProposalView,
  Room,
  RoomMemberView,
  RoomMessage,
  RoomMessagePage,
  RoomMessageView,
  RoomOverview,
  RoomTopic,
  RoomTopicCount,
  Topic,
  TopicDetail,
  TopicLinkView,
  TopicTask,
} from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getProject } from "../db/projects.ts";
import {
  addMember,
  addMessage,
  addProposal,
  createTopic,
  ensureProjectRoom,
  getProposal,
  getTopic,
  getTopicByNum,
  linkTopics,
  listMembers,
  listMessages,
  listProposals,
  listTopicLinks,
  listTopics,
  listVotes,
  moveTopic,
  removeMember,
  vote,
} from "../db/rooms.ts";
import { withTx } from "../db/tx.ts";
import { canMove, isFinalStatus, nextStatuses } from "../rooms/status.ts";
import { parseBody } from "./errors.ts";
import {
  copyAttachments,
  fromDb,
  isTopicAuthor,
  messageView,
  posInt,
  roomActor,
  roomActorKeys,
  roomActorRoles,
  topicAuthorUserId,
  topicView,
} from "./rooms-view.ts";
import type { Row } from "./rooms-view.ts";
import { actorOf } from "./users.ts";

// Чат команды (docs/TEAM-CHAT.md): комната проекта, участники, темы, лента, предложения и голоса.
// Действует тот, кто вошёл (roomActor): человек со входом — `user:<id>`, токен и кука сайта — владелец «owner».
// Живые события — room.message и room.topic на шине, как orchestra.message у оркестра.

export { isTopicAuthor, messageView, roomActor, roomActorKeys, roomActorRoles, topicAuthorUserId, topicView };

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRooms(app, { db: ctx.db, bus: ctx.bus });
}

export function registerRooms(app: FastifyInstance, deps: { db: DatabaseSync; bus: EventBus }): void {
  const { db, bus } = deps;

  /** Комната проекта (создаётся при первом обращении); нет проекта — 404. */
  function roomOf(raw: string): Room {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const project = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return fromDb(() => ensureProjectRoom(db, project.id, project.name, nowSecond()));
  }

  function topicOf(room: Room, raw: string): Topic {
    // номер из пути: не число — такой темы просто нет
    const num = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const t = Number.isSafeInteger(num) && num > 0 ? getTopicByNum(db, room.id, num) : undefined;
    if (!t) throw new BoardError("not_found", `Темы №${raw} нет в чате проекта`);
    return t;
  }

  const emitTopic = (room: Room, t: Topic) =>
    bus.emit({ type: "room.topic", project_id: room.project_id, room_id: room.id, topic: topicView(t) });

  function emitMessage(room: Room, m: RoomMessage): RoomMessageView {
    const view = messageView(m, db);
    const topicNum = m.topic_id === null ? null : (getTopic(db, m.topic_id)?.num ?? null);
    bus.emit({ type: "room.message", project_id: room.project_id, room_id: room.id, topic_num: topicNum, message: view });
    return view;
  }

  function memberViews(roomId: number): RoomMemberView[] {
    const names = new Map(
      (db.prepare("SELECT a.id, a.name FROM agents a JOIN room_members m ON m.agent_id = a.id WHERE m.room_id = ?").all(roomId) as Row[]).map(
        (r) => [Number(r.id), String(r.name)] as const,
      ),
    );
    const userIds = new Map(
      (db.prepare("SELECT id, user_id FROM room_members WHERE room_id = ? AND kind = 'human' AND user_id IS NOT NULL").all(roomId) as Row[]).map(
        (r) => [Number(r.id), Number(r.user_id)] as const,
      ),
    );
    return listMembers(db, roomId).map((m) => ({
      ...m,
      agent_name: m.agent_id === null ? null : (names.get(m.agent_id) ?? null),
      user_id: m.kind === "human" ? (userIds.get(m.id) ?? null) : null,
    }));
  }

  function overview(room: Room): RoomOverview {
    const counts = (
      db.prepare("SELECT kind, status, COUNT(*) AS n FROM topics WHERE room_id = ? GROUP BY kind, status ORDER BY kind, status").all(room.id) as Row[]
    ).map((r) => ({ kind: String(r.kind), status: String(r.status), count: Number(r.n) }) as RoomTopicCount);
    return { room, members: memberViews(room.id), counts };
  }

  function proposalView(p: Proposal): ProposalView {
    const votes = listVotes(db, p.id);
    const score = (kind: "human" | "agent") => {
      const own = votes.filter((v) => v.voter_kind === kind);
      return { for: own.filter((v) => v.value === 1).length, against: own.filter((v) => v.value === -1).length };
    };
    return { ...p, votes, score: score("human"), agent_score: score("agent") };
  }

  function linkViews(t: Topic): TopicLinkView[] {
    const out: TopicLinkView[] = [];
    for (const l of listTopicLinks(db, t.id)) {
      const outgoing = l.from_topic === t.id;
      const other = getTopic(db, outgoing ? l.to_topic : l.from_topic);
      if (!other) continue;
      out.push({
        kind: l.kind,
        direction: outgoing ? "out" : "in",
        topic: { id: other.id, num: other.num, code: topicCode(other), kind: other.kind, title: other.title, status: other.status },
      });
    }
    return out;
  }

  function detail(room: Room, t: Topic): TopicDetail {
    const tasks = (
      db.prepare("SELECT id, title, status FROM tasks WHERE project_id = ? AND topic_id = ? ORDER BY id").all(room.project_id, t.id) as Row[]
    ).map((r): TopicTask => ({ id: String(r.id), title: String(r.title), status: String(r.status) }));
    return { topic: topicView(t), proposals: listProposals(db, t.id).map(proposalView), tasks, links: linkViews(t) };
  }

  /** Тема не закрыта окончательно: в принятом или снятом обсуждении предлагать и голосовать нельзя. */
  function assertOpen(t: Topic, what: string): void {
    if (isFinalStatus(t.kind, t.status)) throw new BoardError("conflict", `${topicCode(t)} в статусе «${t.status}»: ${what} нельзя`);
  }

  // ── комната и участники

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/room", async (req): Promise<RoomOverview> => overview(roomOf(req.params.pid)));

  app.put<{ Params: { pid: string } }>("/api/projects/:pid/room/members", async (req): Promise<RoomOverview> => {
    const room = roomOf(req.params.pid);
    const data = parseBody(SetRoomMembersSchema, req.body);
    fromDb(() =>
      withTx(db, () => {
        for (const m of data.members) {
          const a = db.prepare("SELECT archived_at FROM agents WHERE id = ?").get(m.agent_id) as Row | undefined;
          if (!a) throw new BoardError("bad_request", `Агента ${m.agent_id} нет`);
          if (a.archived_at !== null) throw new BoardError("bad_request", `Агент ${m.agent_id} в архиве`);
        }
        const wanted = new Set(data.members.map((m) => `${m.agent_id}:${m.role}`));
        // люди (владелец, позже участники из Telegram) этим списком не меняются — только агенты
        for (const m of listMembers(db, room.id)) {
          if (m.kind === "agent" && !wanted.has(`${m.agent_id}:${m.role}`)) removeMember(db, room.id, m.id);
        }
        for (const m of data.members) addMember(db, { room_id: room.id, kind: "agent", agent_id: m.agent_id, role: m.role, on_duty: m.on_duty });
      }),
    );
    return overview(room);
  });

  // потолки расхода агентов в чате — только владелец
  app.put<{ Params: { pid: string } }>("/api/projects/:pid/room/limits", async (req): Promise<RoomOverview> => {
    if (actorOf(req, db).kind === "user") throw new BoardError("forbidden", "потолок расхода чата меняет только владелец");
    const room = roomOf(req.params.pid);
    const data = parseBody(SetRoomLimitsSchema, req.body ?? {});
    fromDb(() => {
      if (data.spend_cap_topic !== undefined) db.prepare("UPDATE rooms SET spend_cap_topic = ? WHERE id = ?").run(data.spend_cap_topic, room.id);
      if (data.spend_cap_day !== undefined) db.prepare("UPDATE rooms SET spend_cap_day = ? WHERE id = ?").run(data.spend_cap_day, room.id);
    });
    return overview(roomOf(req.params.pid));
  });

  // ── темы

  app.get<{ Params: { pid: string }; Querystring: { kind?: string; status?: string; mine?: string } }>(
    "/api/projects/:pid/room/topics",
    async (req): Promise<RoomTopic[]> => {
      const room = roomOf(req.params.pid);
      const { kind: rawKind, status: rawStatus, mine } = req.query;
      const kind = rawKind === undefined || rawKind === "" ? undefined : parseBody(TopicKindSchema, rawKind);
      const status =
        rawStatus === undefined || rawStatus === ""
          ? undefined
          : rawStatus
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s !== "")
              .map((s) => parseBody(TopicStatusSchema, s));
      let topics = listTopics(db, room.id, { ...(kind ? { kind } : {}), ...(status ? { status } : {}) });
      // «мои» — открытые вошедшим (по user_id; для тем из Telegram — по привязке telegram_user_id → user_id) или те, что он ведёт
      if (mine === "1" || mine === "true") {
        const actor = roomActor(req, db);
        const seen = new Map<string, boolean>(); // один запрос на ключ автора, а не на каждую тему
        const isMine = (key: string): boolean => {
          let v = seen.get(key);
          if (v === undefined) seen.set(key, (v = isTopicAuthor(db, room.id, actor, key)));
          return v;
        };
        topics = topics.filter((t) => isMine(t.author) || (t.owner !== null && isMine(t.owner)));
      }
      return topics.map(topicView);
    },
  );

  app.get<{ Params: { pid: string; num: string } }>("/api/projects/:pid/room/topics/:num", async (req): Promise<TopicDetail> => {
    const room = roomOf(req.params.pid);
    return detail(room, topicOf(room, req.params.num));
  });

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/room/topics", async (req, reply): Promise<TopicDetail> => {
    const room = roomOf(req.params.pid);
    const data = parseBody(CreateRoomTopicSchema, req.body);
    const actor = roomActor(req, db);
    const time = nowSecond();
    const { topic, copy } = fromDb(() =>
      withTx(db, () => {
        // сообщение общего чата, которое становится темой: только этой комнаты и без темы
        const src =
          data.from_message === undefined
            ? undefined
            : (db.prepare("SELECT * FROM room_messages WHERE id = ? AND room_id = ? AND topic_id IS NULL").get(data.from_message, room.id) as Row | undefined);
        if (data.from_message !== undefined && !src) throw new BoardError("bad_request", `Сообщения ${data.from_message} нет в общем чате проекта`);
        const t = createTopic(db, {
          room_id: room.id,
          kind: data.kind,
          title: data.title,
          author: actor,
          brief: data.brief,
          due: data.due ?? null,
          severity: data.severity ?? null,
          env: data.env ?? null,
          time,
        });
        // копия первым сообщением темы; reply_to — ссылка на исходное в общем чате
        const c = src
          ? addMessage(db, actor, {
              room_id: room.id,
              topic_id: t.id,
              text: String(src.text),
              reply_to: Number(src.id),
              attachments: copyAttachments(src.attachments),
              time,
            })
          : undefined;
        return { topic: t, copy: c };
      }),
    );
    emitTopic(room, topic);
    if (copy) emitMessage(room, copy);
    reply.code(201);
    return detail(room, topic);
  });

  app.post<{ Params: { pid: string; num: string } }>("/api/projects/:pid/room/topics/:num/move", async (req): Promise<RoomTopic> => {
    const room = roomOf(req.params.pid);
    const t = topicOf(room, req.params.num);
    const data = parseBody(MoveRoomTopicSchema, req.body);
    if (!canMove(t.kind, t.status, data.to, t.attempts)) {
      const next = nextStatuses(t.kind, t.status, t.attempts);
      throw new BoardError(
        "conflict",
        `${topicCode(t)}: из «${t.status}» в «${data.to}» перейти нельзя — ${next.length > 0 ? `можно: ${next.join(", ")}` : "тема закрыта"}`,
      );
    }
    const moved = fromDb(() => moveTopic(db, t.id, data.to, roomActor(req, db), nowSecond(), data.reason));
    emitTopic(room, moved);
    const sys = listMessages(db, room.id, { topic_id: moved.id, limit: 1 })[0];
    if (sys) emitMessage(room, sys);
    return topicView(moved);
  });

  app.post<{ Params: { pid: string; num: string } }>("/api/projects/:pid/room/topics/:num/link", async (req, reply): Promise<TopicLinkView[]> => {
    const room = roomOf(req.params.pid);
    const t = topicOf(room, req.params.num);
    const data = parseBody(LinkRoomTopicSchema, req.body);
    const other = topicOf(room, String(data.to));
    if (other.id === t.id) throw new BoardError("bad_request", "Тему нельзя связать с самой собой");
    fromDb(() => linkTopics(db, t.id, other.id, data.kind));
    emitTopic(room, t);
    emitTopic(room, other);
    reply.code(201);
    return linkViews(t);
  });

  // ── предложения и голоса

  app.post<{ Params: { pid: string; num: string } }>("/api/projects/:pid/room/topics/:num/proposals", async (req, reply): Promise<ProposalView> => {
    const room = roomOf(req.params.pid);
    const t = topicOf(room, req.params.num);
    const data = parseBody(CreateRoomProposalSchema, req.body);
    if (t.kind !== "discussion") throw new BoardError("conflict", `${topicCode(t)} — не обсуждение: предложения только в обсуждениях`);
    assertOpen(t, "добавлять предложения");
    const p = fromDb(() => addProposal(db, { topic_id: t.id, author: roomActor(req, db), ...data, time: nowSecond() }));
    emitTopic(room, t);
    reply.code(201);
    return proposalView(p);
  });

  app.post<{ Params: { pid: string; id: string } }>("/api/projects/:pid/room/proposals/:id/vote", async (req): Promise<ProposalView> => {
    const room = roomOf(req.params.pid);
    const id = posInt(req.params.id, "id");
    const p = id === undefined ? undefined : getProposal(db, id);
    const t = p ? getTopic(db, p.topic_id) : undefined;
    if (!p || !t || t.room_id !== room.id) throw new BoardError("not_found", `Предложения ${req.params.id} нет в чате проекта`);
    const data = parseBody(RoomVoteSchema, req.body);
    if (p.status !== "open") throw new BoardError("conflict", `Предложение П-${p.num} уже «${p.status}»: голосовать нельзя`);
    assertOpen(t, "голосовать");
    fromDb(() => vote(db, roomActor(req, db), { proposal_id: p.id, value: data.value, reason: data.reason ?? null }));
    emitTopic(room, t);
    return proposalView(getProposal(db, p.id)!);
  });

  // ── лента

  app.get<{ Params: { pid: string }; Querystring: { topic?: string; before?: string; limit?: string } }>(
    "/api/projects/:pid/room/messages",
    async (req): Promise<RoomMessagePage> => {
      const room = roomOf(req.params.pid);
      const { topic, before: rawBefore, limit: rawLimit } = req.query;
      const topicId = topic === undefined || topic === "" || topic === "general" ? null : topicOf(room, topic).id;
      const before = posInt(rawBefore, "before");
      const limit = posInt(rawLimit, "limit") ?? 50;
      if (limit > ROOM_PAGE_MAX) throw new BoardError("bad_request", `Неверный параметр limit: не больше ${ROOM_PAGE_MAX}`);
      // на одно больше: если пришло, есть и более ранняя страница
      const rows = listMessages(db, room.id, { topic_id: topicId, limit: limit + 1, ...(before !== undefined ? { before } : {}) });
      const more = rows.length > limit;
      const page = more ? rows.slice(1) : rows;
      return { messages: page.map((m) => messageView(m, db)), next_before: more ? page[0]!.id : null };
    },
  );

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/room/messages", async (req, reply): Promise<RoomMessageView> => {
    const room = roomOf(req.params.pid);
    const data = parseBody(PostRoomMessageSchema, req.body);
    const topicId = data.topic === undefined ? null : topicOf(room, String(data.topic)).id;
    // человек со входом пишет от себя (user:<id>, участник комнаты), остальные с сайта — владелец
    const m = fromDb(() =>
      addMessage(db, roomActor(req, db), {
        room_id: room.id,
        topic_id: topicId,
        text: data.text,
        ...(data.reply_to !== undefined ? { reply_to: data.reply_to } : {}),
        ...(data.attachments ? { attachments: data.attachments } : {}),
        time: nowSecond(),
      }),
    );
    reply.code(201);
    return emitMessage(room, m);
  });
}
