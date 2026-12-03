import { useEffect, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { RoomMessagePage, RoomMessageView } from "@sheberhana/shared";
import { listAgents, qk } from "../../api.ts";
import { getRoom, getRoomTopic, listRoomMessages, listRoomTopics, roomsKeys } from "../../api/rooms.ts";
import { useViewer } from "../../auth/viewer.ts";
import { subscribeEvents } from "../../events.ts";
import { isRoomOwner } from "./permissions.ts";

/** Ключ «пишет…»: номер темы или общий чат. */
export const typingKey = (num: number | null) => (num === null ? "general" : String(num));

/** Добавить сообщение в загруженную ленту (без повтора); лента не загружена — ничего. */
export function appendMessage(client: QueryClient, pid: number, num: number | null, m: RoomMessageView): void {
  client.setQueryData<RoomMessagePage>(roomsKeys.roomMessages(pid, num), (old) =>
    old && !old.messages.some((x) => x.id === m.id) ? { ...old, messages: [...old.messages, m] } : old,
  );
}

/** Перечитать всё о чате проекта: темы, счётчики, карточки, ленты. */
export function refreshRoom(client: QueryClient, pid: number): void {
  void client.invalidateQueries({ queryKey: roomsKeys.room(pid) });
}

/**
 * Данные страницы «Чат»: комната, темы (с фильтром «мои»), открытая тема и её лента, агенты (имена и модели).
 * Живые события проекта: `room.message` дописывает ленту без перезапроса, `room.topic` перечитывает темы
 * и карточку, `room.typing` — «пишет…» по темам.
 */
export function useRoom(pid: number, num: number | null, mine: boolean) {
  const client = useQueryClient();
  const viewer = useViewer();
  const overview = useQuery({ queryKey: roomsKeys.roomOverview(pid), queryFn: () => getRoom(pid), enabled: pid > 0 });
  const topics = useQuery({ queryKey: roomsKeys.roomTopics(pid, mine), queryFn: () => listRoomTopics(pid, mine), enabled: pid > 0 });
  const topic = useQuery({
    queryKey: roomsKeys.roomTopic(pid, num ?? 0),
    queryFn: () => getRoomTopic(pid, num!),
    enabled: pid > 0 && num !== null,
  });
  const messages = useQuery({
    queryKey: roomsKeys.roomMessages(pid, num),
    queryFn: () => listRoomMessages(pid, num),
    enabled: pid > 0,
  });
  // /api/agents доступен только владельцу; человеку имена агентов приходят в overview.members (agent_name).
  // Пока /api/me не ответил, не спрашиваем: иначе человек со входом получит лишний отказ 403.
  const agents = useQuery({ queryKey: qk.agents(), queryFn: () => listAgents(), enabled: viewer.kind !== "pending" && isRoomOwner(viewer) });
  const [writing, setWriting] = useState<Record<string, string[]>>({});

  useEffect(() => {
    if (!(pid > 0)) return;
    return subscribeEvents((e) => {
      if (!("project_id" in e) || e.project_id !== pid) return;
      if (e.type === "room.message") {
        appendMessage(client, pid, e.topic_num, e.message);
        // счётчики и порядок тем зависят от свежести — список перечитывается
        void client.invalidateQueries({ queryKey: ["room", pid, "topics"] });
      } else if (e.type === "room.topic") {
        void client.invalidateQueries({ queryKey: ["room", pid, "topics"] });
        void client.invalidateQueries({ queryKey: roomsKeys.roomOverview(pid) });
        void client.invalidateQueries({ queryKey: roomsKeys.roomTopic(pid, e.topic.num) });
      } else if (e.type === "room.typing") {
        setWriting((old) => ({ ...old, [typingKey(e.topic_num)]: e.writing }));
      }
    });
  }, [client, pid]);

  return { overview, topics, topic, messages, agents: agents.data ?? [], writing: writing[typingKey(num)] ?? [] };
}
