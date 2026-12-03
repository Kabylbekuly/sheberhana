import type { DatabaseSync } from "node:sqlite";
import { ChatCardSchema } from "@sheberhana/shared";
import type { ChatCard, ChatMessage } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { addChatMessage, getChat } from "../db/chats.ts";
import { DbError } from "../db/tx.ts";

// Карточки в ленте чата (SPR-59): сообщение author "system", kind "card", текст — JSON карточки.
// Живое состояние карточек сайт читает GET …/chats/:id/links; событие chat.cards — «перечитать».

export interface PostCardInput {
  project_id: number;
  chat_id: number;
  card: ChatCard;
  time?: string;
}

/** Пишет карточку в чат проекта и шлёт chat.message. Чат чужого проекта или битая карточка — DbError. */
export function postCard(db: DatabaseSync, bus: EventBus, input: PostCardInput): ChatMessage {
  const parsed = ChatCardSchema.safeParse(input.card);
  if (!parsed.success) throw new DbError("invalid", "неверная карточка чата");
  if (!getChat(db, input.project_id, input.chat_id)) {
    throw new DbError("not_found", `чат ${input.chat_id} не найден в проекте ${input.project_id}`);
  }
  const message = addChatMessage(db, {
    chat_id: input.chat_id,
    author: "system",
    kind: "card",
    text: JSON.stringify(parsed.data),
    ...(input.time !== undefined ? { time: input.time } : {}),
  });
  bus.emit({ type: "chat.message", project_id: input.project_id, chat_id: input.chat_id, message });
  return message;
}

/** Живое состояние карточек чата изменилось. */
export function cardsChanged(bus: EventBus, projectId: number, chatId: number): void {
  bus.emit({ type: "chat.cards", project_id: projectId, chat_id: chatId });
}
