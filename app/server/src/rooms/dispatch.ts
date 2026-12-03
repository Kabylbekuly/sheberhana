import type { DatabaseSync } from "node:sqlite";
import { MemberRoleSchema, parseMentions, topicCode } from "@sheberhana/shared";
import type { MemberRole, RoomMember, RoomMessage, ServerEvent, Topic, TopicStatus } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { getRoom, getTopic, listMembers } from "../db/rooms.ts";

// Когда говорит агент в чате команды (docs/TEAM-CHAT.md, «Когда говорит агент»): только по поводу —
// @роль в сообщении, новое обращение (аналитик), эскалация (техлид), ответ на сообщение агента в теме,
// ответ автора на «нужны уточнения». Сообщения агентов и системы агентов не зовут (без круговых ответов).
// Очередь: в одной теме не больше одного хода сразу, в комнате — не больше двух; пока агент пишет — room.typing.

type Row = Record<string, unknown>;

/** Сколько ходов агентов сразу в одной комнате. */
export const ROOM_PARALLEL = 2;

export interface DispatchCall {
  room_id: number;
  /** null — общий чат комнаты. */
  topic_id: number | null;
  role: MemberRole;
  /** Повод для промпта: номера и роли, без текста сообщений. */
  reason: string;
}

const isAgentKey = (key: string) => key.startsWith("agent:");

/** Дежурный агент роли в комнате (первый по порядку записи); нет — undefined. */
export function dutyAgent(db: DatabaseSync, roomId: number, role: MemberRole): RoomMember | undefined {
  return listMembers(db, roomId).find((m) => m.kind === "agent" && m.role === role && m.on_duty && m.agent_id !== null);
}

/** Обсуждение ведёт ведущий-агент раундами: дежурный модератор есть, ведёт не человек, вывода ещё нет. */
export function ledByModerator(db: DatabaseSync, topic: Topic): boolean {
  return (
    topic.kind === "discussion" &&
    ["open", "ideas", "converge"].includes(topic.status) &&
    (topic.owner === null || topic.owner.startsWith("agent:")) &&
    dutyAgent(db, topic.room_id, "moderator") !== undefined
  );
}

/** Последнее сообщение темы до id не от автора и не системное. */
function lastOtherBefore(db: DatabaseSync, topicId: number, beforeId: number, author: string): { kind: string } | undefined {
  return db
    .prepare("SELECT kind FROM room_messages WHERE topic_id = ? AND id < ? AND author <> ? AND author <> 'system' ORDER BY id DESC LIMIT 1")
    .get(topicId, beforeId, author) as { kind: string } | undefined;
}

/**
 * Кого звать на сообщение. Сообщения агентов и системы — никого. Иначе:
 * - каждая роль из `@роль` (кроме owner);
 * - ответ (reply_to) на сообщение агента в той же теме — его роль;
 * - автор обращения пишет, пока оно ждёт его (waiting) или сразу после вопроса в разборе — аналитик.
 * Обсуждение, которое ведёт ведущий-агент (ledByModerator), — никого: слово дают раунды (rooms/discussion.ts),
 * @роль там учитывается в следующем раунде.
 */
export function callsForMessage(db: DatabaseSync, m: RoomMessage): DispatchCall[] {
  if (m.author === "system" || m.kind === "system" || isAgentKey(m.author)) return [];
  const led = m.topic_id === null ? undefined : getTopic(db, m.topic_id);
  if (led && ledByModerator(db, led)) return [];
  const out: DispatchCall[] = [];
  const add = (role: MemberRole, reason: string) => {
    if (role !== "owner" && !out.some((c) => c.role === role)) out.push({ room_id: m.room_id, topic_id: m.topic_id, role, reason });
  };
  for (const role of parseMentions(m.text)) add(role, `упоминание @${role} в сообщении №${m.id}`);

  const topic = m.topic_id === null ? undefined : getTopic(db, m.topic_id);
  if (m.reply_to !== null) {
    const parent = db.prepare("SELECT author, author_role, topic_id FROM room_messages WHERE id = ?").get(m.reply_to) as Row | undefined;
    const role = MemberRoleSchema.safeParse(parent?.author_role);
    if (parent && isAgentKey(String(parent.author)) && role.success && (parent.topic_id ?? null) === m.topic_id) {
      add(role.data, `ответ на сообщение №${m.reply_to} в сообщении №${m.id}`);
    }
  }
  if (topic && topic.kind === "case" && m.author === topic.author) {
    const answering =
      topic.status === "waiting" || (topic.status === "triage" && lastOtherBefore(db, topic.id, m.id, m.author)?.kind === "question");
    if (answering) add("analyst", `автор ответил на уточнение в сообщении №${m.id}`);
  }
  return out;
}

/**
 * Кого звать на изменение темы; prev — статус, который диспетчер видел раньше (undefined — тема новая для него).
 * Новое обращение (signal, агенты в нём ещё не писали) — аналитик; переход в escalated — техлид.
 */
export function callsForTopic(db: DatabaseSync, topic: Topic, prev: TopicStatus | undefined): DispatchCall[] {
  if (topic.kind !== "case") return [];
  const call = (role: MemberRole, reason: string): DispatchCall[] => [{ room_id: topic.room_id, topic_id: topic.id, role, reason }];
  if (topic.status === "signal" && prev === undefined) {
    const spoke = db.prepare("SELECT 1 FROM room_messages WHERE topic_id = ? AND author LIKE 'agent:%' LIMIT 1").get(topic.id);
    return spoke ? [] : call("analyst", `новое обращение ${topicCode(topic)}`);
  }
  if (topic.status === "escalated" && prev !== "escalated") return call("techlead", `обращение ${topicCode(topic)} эскалировано`);
  return [];
}

export interface DispatcherDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Ход агента (roomAgentTurn); ошибки глотаются — ход сам пишет о сбое в тему. */
  run(call: DispatchCall & { agent_id: number }): Promise<unknown>;
  parallel?: number | undefined;
}

interface Queued extends DispatchCall {
  agent_id: number;
}

const topicKey = (c: { room_id: number; topic_id: number | null }) => `${c.room_id}:${c.topic_id ?? "general"}`;

export interface RoomDispatcher {
  /** Поставить зов в очередь (дежурный агент роли; нет дежурного — ничего). true — поставлен. */
  enqueue(call: DispatchCall): boolean;
  /** Обещание: все поставленные ходы закончились. */
  idle(): Promise<void>;
  /** Сколько ходов идёт сейчас в комнате. */
  running(roomId: number): number;
  stop(): void;
}

/** Диспетчер: слушает room.message и room.topic на шине и зовёт агентов по правилам выше. */
export function startRoomDispatcher(deps: DispatcherDeps): RoomDispatcher {
  const { db, bus } = deps;
  const parallel = deps.parallel ?? ROOM_PARALLEL;
  const queue: Queued[] = [];
  /** Кто пишет: ключ темы → ключи агентов. */
  const writing = new Map<string, Set<string>>();
  const perRoom = new Map<number, number>();
  const seen = new Map<number, TopicStatus>();
  let active = 0;
  let stopped = false;
  let waiters: (() => void)[] = [];

  const typing = (c: Queued) => {
    const room = getRoom(db, c.room_id);
    if (!room) return;
    const num = c.topic_id === null ? null : (getTopic(db, c.topic_id)?.num ?? null);
    bus.emit({ type: "room.typing", project_id: room.project_id, room_id: room.id, topic_num: num, writing: [...(writing.get(topicKey(c)) ?? [])] });
  };

  const settle = () => {
    if (active > 0 || queue.length > 0) return;
    const w = waiters;
    waiters = [];
    for (const fn of w) fn();
  };

  function pump(): void {
    for (let i = 0; i < queue.length; ) {
      const c = queue[i]!;
      const key = topicKey(c);
      if ((writing.get(key)?.size ?? 0) > 0 || (perRoom.get(c.room_id) ?? 0) >= parallel) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      start(c);
    }
    settle();
  }

  function start(c: Queued): void {
    const key = topicKey(c);
    const who = `agent:${c.agent_id}`;
    writing.set(key, new Set([...(writing.get(key) ?? []), who]));
    perRoom.set(c.room_id, (perRoom.get(c.room_id) ?? 0) + 1);
    active += 1;
    typing(c);
    void (async () => {
      try {
        await deps.run(c);
      } catch {
        /* ход сам пишет о сбое */
      } finally {
        writing.get(key)?.delete(who);
        if (writing.get(key)?.size === 0) writing.delete(key);
        perRoom.set(c.room_id, (perRoom.get(c.room_id) ?? 1) - 1);
        active -= 1;
        typing(c);
        if (!stopped) pump();
        else settle();
      }
    })();
  }

  function enqueue(call: DispatchCall): boolean {
    if (stopped) return false;
    const duty = dutyAgent(db, call.room_id, call.role);
    if (!duty || duty.agent_id === null) return false;
    // тот же зов уже ждёт в очереди — второй не нужен: ход прочитает тред целиком
    if (queue.some((q) => topicKey(q) === topicKey(call) && q.role === call.role)) return false;
    queue.push({ ...call, agent_id: duty.agent_id });
    pump();
    return true;
  }

  const onEvent = (e: ServerEvent) => {
    try {
      if (e.type === "room.message") {
        for (const c of callsForMessage(db, e.message)) enqueue(c);
      } else if (e.type === "room.topic") {
        const t = getTopic(db, e.topic.id);
        if (!t) return;
        const prev = seen.get(t.id);
        seen.set(t.id, t.status);
        for (const c of callsForTopic(db, t, prev)) enqueue(c);
      }
    } catch {
      /* диспетчер не должен ронять шину */
    }
  };
  const off = bus.on(onEvent);

  return {
    enqueue,
    running: (roomId) => perRoom.get(roomId) ?? 0,
    idle: () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve);
        settle();
      }),
    stop() {
      stopped = true;
      queue.length = 0;
      off();
      settle();
    },
  };
}
