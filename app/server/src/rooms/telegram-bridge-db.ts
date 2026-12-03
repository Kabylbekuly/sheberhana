import type { DatabaseSync } from "node:sqlite";

// Записи моста Telegram ↔ чат проекта (миграция 20261202-spr-45-server-tg-bridge): тема sheberhana ↔ тема форума
// (или сообщение-заголовок в группе без тем), сообщение чата ↔ сообщения Telegram, правки из Telegram.

type Row = Record<string, unknown>;

export interface TopicTelegram {
  chat_id: number;
  /** message_thread_id темы форума или id сообщения-заголовка в группе без тем. */
  thread: number;
  closed: boolean;
}

/** Куда тема выведена в Telegram; не выводилась — undefined. */
export function topicTelegram(db: DatabaseSync, topicId: number): TopicTelegram | undefined {
  const r = db.prepare("SELECT telegram_chat_id, telegram_topic_id, telegram_closed FROM topics WHERE id = ?").get(topicId) as Row | undefined;
  if (!r || r.telegram_topic_id === null || r.telegram_chat_id === null) return undefined;
  return { chat_id: Number(r.telegram_chat_id), thread: Number(r.telegram_topic_id), closed: Number(r.telegram_closed) === 1 };
}

export function setTopicTelegram(db: DatabaseSync, topicId: number, chatId: number, thread: number): void {
  db.prepare("UPDATE topics SET telegram_chat_id = ?, telegram_topic_id = ?, telegram_closed = 0 WHERE id = ?").run(chatId, thread, topicId);
}

export function setTopicTelegramClosed(db: DatabaseSync, topicId: number, closed: boolean): void {
  db.prepare("UPDATE topics SET telegram_closed = ? WHERE id = ?").run(closed ? 1 : 0, topicId);
}

/** Тема комнаты по теме форума / заголовку в группе chatId; нет — undefined. */
export function topicByTelegram(db: DatabaseSync, roomId: number, chatId: number, thread: number): number | undefined {
  const r = db
    .prepare("SELECT id FROM topics WHERE room_id = ? AND telegram_chat_id = ? AND telegram_topic_id = ?")
    .get(roomId, chatId, thread) as Row | undefined;
  return r ? Number(r.id) : undefined;
}

/** Запомнить: сообщение Telegram tgMessageId в группе chatId — это сообщение чата messageId. */
export function mapTelegramMessage(db: DatabaseSync, m: { chat_id: number; tg_message_id: number; room_id: number; message_id: number }): void {
  db.prepare(
    "INSERT INTO room_telegram_messages (chat_id, tg_message_id, room_id, message_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
  ).run(m.chat_id, m.tg_message_id, m.room_id, m.message_id);
}

/** Сообщение чата и его тема по сообщению Telegram; нет — undefined. */
export function messageByTelegram(db: DatabaseSync, chatId: number, tgMessageId: number): { id: number; topic_id: number | null } | undefined {
  const r = db
    .prepare(
      `SELECT m.id, m.topic_id FROM room_telegram_messages t JOIN room_messages m ON m.id = t.message_id
       WHERE t.chat_id = ? AND t.tg_message_id = ?`,
    )
    .get(chatId, tgMessageId) as Row | undefined;
  return r ? { id: Number(r.id), topic_id: r.topic_id === null ? null : Number(r.topic_id) } : undefined;
}

/** Первое сообщение Telegram в группе chatId для сообщения чата (на него отвечают reply); нет — undefined. */
export function telegramIdOf(db: DatabaseSync, chatId: number, messageId: number): number | undefined {
  const r = db
    .prepare("SELECT tg_message_id FROM room_telegram_messages WHERE message_id = ? AND chat_id = ? ORDER BY tg_message_id LIMIT 1")
    .get(messageId, chatId) as Row | undefined;
  return r ? Number(r.tg_message_id) : undefined;
}

/** Сообщение чата из Telegram по external_id (`<chat_id>:<message_id>`); нет — undefined. */
export function messageByExternal(db: DatabaseSync, roomId: number, externalId: string): { id: number; author: string } | undefined {
  const r = db
    .prepare("SELECT id, author FROM room_messages WHERE room_id = ? AND source = 'telegram' AND external_id = ?")
    .get(roomId, externalId) as Row | undefined;
  return r ? { id: Number(r.id), author: String(r.author) } : undefined;
}

/** Правка сообщения в Telegram: новый текст и время правки. */
export function editRoomMessage(db: DatabaseSync, id: number, text: string, time: string): void {
  db.prepare("UPDATE room_messages SET text = ?, edited = ? WHERE id = ?").run(text, time, id);
}
