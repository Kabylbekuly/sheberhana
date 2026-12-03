import type { DatabaseSync } from "node:sqlite";
import { topicCode } from "@sheberhana/shared";
import type { NotificationKind, RoomTopic } from "@sheberhana/shared";
import { roomLink } from "./attention.ts";

// Уведомления владельцу по темам чата команды. Отправляет notify/notifier.ts (те же правила: тихие часы,
// флаги каналов, Jev), здесь — только решение «о чём и каким видом»: вывод обсуждения ждёт «Принять»
// (ready_to_accept) и эскалация обращения (failed). Ссылка ведёт на тему.

export interface RoomNotice {
  kind: NotificationKind;
  project_id: number;
  title: string;
  text: string;
  url: string;
}

/**
 * Уведомление о переходе темы, если он требует владельца. prev — статус, который подписчик видел раньше
 * (undefined — тема ещё не встречалась, например после перезапуска сервиса).
 * Повторный room.topic того же статуса (новое сообщение, голос) уведомления не даёт; уже записанное уведомление
 * с той же ссылкой не повторяется (в т. ч. запись rooms/discussion.ts без notifyOwner).
 */
export function roomTopicNotice(db: DatabaseSync, projectId: number, topic: RoomTopic, prev: string | undefined): RoomNotice | null {
  if (prev === topic.status) return null;
  const code = topicCode(topic);
  const url = roomLink(projectId, topic.num);
  let n: RoomNotice;
  if (topic.kind === "discussion" && topic.status === "conclusion") {
    n = {
      kind: "ready_to_accept",
      project_id: projectId,
      title: `Чат: вывод ${code} ждёт решения`,
      text: `Вывод обсуждения «${topic.title}» готов — принять или доработать`,
      url,
    };
  } else if (topic.kind === "case" && topic.status === "escalated") {
    const n2 = topic.attempts > 0 ? ` после ${topic.attempts} неудачных проверок` : "";
    n = {
      kind: "failed",
      project_id: projectId,
      title: `Чат: ${code} эскалировано`,
      text: `Обращение «${topic.title}» эскалировано${n2} — нужен разбор`,
      url,
    };
  } else {
    return null;
  }
  // уже есть такое уведомление с момента перехода (тема не встречалась — любое прежнее)
  const since = prev === undefined ? "" : topic.updated;
  const dup = db.prepare("SELECT 1 FROM notifications WHERE kind = ? AND url = ? AND time >= ? LIMIT 1").get(n.kind, url, since);
  return dup ? null : n;
}
