/**
 * Чат команды проекта (docs/TEAM-CHAT.md): комната, участники, темы, лента и ход обращения.
 * Маршруты сервиса — `server/src/api/rooms.ts` и `rooms-case.ts`. Ключи запросов — `roomsKeys` здесь же:
 * как у других областей, уходят в `qk` через `api/index.ts`.
 */
import { RoomMessagePageSchema, RoomMessageViewSchema, RoomOverviewSchema, RoomTopicSchema, TopicDetailSchema, TopicTaskSchema } from "@sheberhana/shared";
import type {
  CreateRoomTopicInput,
  PostRoomMessage,
  RoomMessagePage,
  RoomMessageView,
  RoomOverview,
  RoomTopic,
  SetRoomMembersInput,
  SetRoomLimits,
  TopicDetail,
  TopicTask,
} from "@sheberhana/shared";
import { P, list, request } from "./client.ts";
import type { Parser } from "./client.ts";

/**
 * Действие с обращением (`POST …/room/topics/:num/case`). Схема сервиса (`CaseActionSchema`) пока лежит
 * в `server/src/api/rooms-case.ts`, а не в shared, — тип описан здесь по ней.
 */
export type CaseAction =
  | { action: "take" }
  | { action: "duplicate"; of: number }
  | { action: "not_a_bug"; reason: string }
  | { action: "need_info"; question: string }
  | { action: "task"; title: string; body?: string }
  | { action: "retest_ok" }
  | { action: "retest_fail"; what: string }
  | { action: "reopen" };

export type CaseActionKind = CaseAction["action"];

/** Ответ действия: тема после него, созданная задача-черновик и новое обращение при «Открыть заново». */
export interface CaseActionResult {
  topic: RoomTopic;
  task: TopicTask | null;
  reopened: RoomTopic | null;
}

// zod на сайте напрямую не подключён — ответ проверяется схемами shared по полям
const CaseActionResultParser: Parser<CaseActionResult> = {
  parse(data) {
    const o = (data ?? {}) as Record<string, unknown>;
    return {
      topic: RoomTopicSchema.parse(o.topic),
      task: TopicTaskSchema.nullable().parse(o.task ?? null),
      reopened: RoomTopicSchema.nullable().parse(o.reopened ?? null),
    };
  },
};

const R = (pid: number) => `${P(pid)}/room`;

/** Комната проекта: участники и счётчики тем (комната создаётся при первом обращении). */
export const getRoom = (pid: number): Promise<RoomOverview> => request(RoomOverviewSchema, "GET", R(pid));
/** Участники-агенты целиком: роль и дежурство. */
export const setRoomMembers = (pid: number, body: SetRoomMembersInput): Promise<RoomOverview> =>
  request(RoomOverviewSchema, "PUT", `${R(pid)}/members`, body);
/** Потолки расхода агентов в чате ($): на тему и/или на день. */
export const setRoomLimits = (pid: number, body: SetRoomLimits): Promise<RoomOverview> =>
  request(RoomOverviewSchema, "PUT", `${R(pid)}/limits`, body);

/** Темы комнаты; `mine` — открытые владельцем или те, что он ведёт. */
export const listRoomTopics = (pid: number, mine = false): Promise<RoomTopic[]> =>
  request(list(RoomTopicSchema), "GET", `${R(pid)}/topics${mine ? "?mine=1" : ""}`);
export const getRoomTopic = (pid: number, num: number): Promise<TopicDetail> =>
  request(TopicDetailSchema, "GET", `${R(pid)}/topics/${num}`);
/** Новая тема; `from_message` — сделать темой сообщение общего чата. */
export const createRoomTopic = (pid: number, body: CreateRoomTopicInput): Promise<TopicDetail> =>
  request(TopicDetailSchema, "POST", `${R(pid)}/topics`, body);

/** Лента: `topic` — номер темы (нет — общий чат); `before` — курсор более ранней страницы. */
export const listRoomMessages = (pid: number, topic: number | null, before?: number): Promise<RoomMessagePage> => {
  const q = new URLSearchParams();
  if (topic !== null) q.set("topic", String(topic));
  if (before !== undefined) q.set("before", String(before));
  const s = q.toString();
  return request(RoomMessagePageSchema, "GET", `${R(pid)}/messages${s ? `?${s}` : ""}`);
};
export const postRoomMessage = (pid: number, body: PostRoomMessage): Promise<RoomMessageView> =>
  request(RoomMessageViewSchema, "POST", `${R(pid)}/messages`, body);

/** Ход обращения кнопкой: взять, итог разбора, задача, перепроверка, открыть заново. */
export const caseAction = (pid: number, num: number, body: CaseAction): Promise<CaseActionResult> =>
  request(CaseActionResultParser, "POST", `${R(pid)}/topics/${num}/case`, body);

export const roomsKeys = {
  /** Всё о чате проекта — префикс для сброса. */
  room: (pid: number) => ["room", pid] as const,
  roomOverview: (pid: number) => ["room", pid, "overview"] as const,
  roomTopics: (pid: number, mine: boolean) => ["room", pid, "topics", mine ? "mine" : "all"] as const,
  roomTopic: (pid: number, num: number) => ["room", pid, "topic", num] as const,
  /** Лента темы `num`; `null` — общий чат. */
  roomMessages: (pid: number, num: number | null) => ["room", pid, "messages", num ?? "general"] as const,
};
