import type { DatabaseSync } from "node:sqlite";
import { topicCode } from "@sheberhana/shared";
import type { Topic } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { nowSecond } from "../core/time.ts";
import { addSystemMessage, moveTopic } from "../db/rooms.ts";
import { withTx } from "../db/tx.ts";
import type { CaseActions } from "./agent-actions.ts";
import { takeCase, triageCase } from "./case.ts";
import { canMove } from "./status.ts";

// Переходник: действия обращения, которые агент чата вызывает из своего хода (rooms/agent-actions.ts),
// выполняются теми же функциями хода обращения, что и кнопки сайта (rooms/case.ts).

export function caseActionsFor(deps: { db: DatabaseSync; board: Board; now?: () => string }): CaseActions {
  const { db, board } = deps;
  const now = deps.now ?? (() => nowSecond());
  return {
    takeTriage(topic: Topic, actor: string): void {
      takeCase(db, topic.id, actor, now());
    },
    needInfo(topic: Topic, actor: string, question: string): void {
      triageCase({ db, board }, topic.id, actor, { result: "need_info", question }, now());
    },
    createTask(topic: Topic, actor: string, task: { title: string; body: string }): void {
      triageCase({ db, board }, topic.id, actor, { result: "task", title: task.title, body: task.body }, now());
    },
    escalate(topic: Topic, actor: string, reason: string): void {
      const time = now();
      // статус меняется, только где правила его позволяют (из fixing/retest); на разборе — только зов лида и техлида
      const move = canMove(topic.kind, topic.status, "escalated");
      withTx(db, () => {
        if (move) moveTopic(db, topic.id, "escalated", actor, time, reason);
        addSystemMessage(db, {
          room_id: topic.room_id,
          topic_id: topic.id,
          text: `@lead @techlead: ${topicCode(topic)} ${move ? "эскалировано" : "нужен ваш разбор"} — ${reason}`,
          time,
        });
      });
    },
  };
}
