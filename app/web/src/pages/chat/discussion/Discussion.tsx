import { useQuery } from "@tanstack/react-query";
import type { TopicDetail } from "@sheberhana/shared";

import { listRoomMessages, roomsKeys } from "../../../api/rooms.ts";
import { Conclusion } from "./Conclusion.tsx";
import { Progress } from "./Progress.tsx";
import { Proposals } from "./Proposals.tsx";
import { roundsInPhase } from "./labels.ts";

/**
 * Обсуждение в карточке темы (docs/TEAM-CHAT.md, «Обсуждение: от темы до вывода»): ход, предложения и вывод.
 * Раунды считаются по системным меткам ленты темы — лента та же, что в треде (общий ключ запроса).
 */
export function Discussion({ pid, detail }: { pid: number; detail: TopicDetail }) {
  const { topic, proposals } = detail;
  const messages = useQuery({
    queryKey: roomsKeys.roomMessages(pid, topic.num),
    queryFn: () => listRoomMessages(pid, topic.num),
    enabled: topic.kind === "discussion",
  });
  if (topic.kind !== "discussion") return null;
  return (
    <div data-part="discussion" className="flex flex-col gap-3">
      <Progress pid={pid} topic={topic} rounds={roundsInPhase(messages.data?.messages ?? [])} />
      <Proposals pid={pid} topic={topic} proposals={proposals} />
      <Conclusion pid={pid} topic={topic} />
    </div>
  );
}
