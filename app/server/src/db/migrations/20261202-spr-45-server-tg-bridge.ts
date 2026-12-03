// Мост группы Telegram и чата проекта (SPR-45 TG_ROOM_BRIDGE, docs/TEAM-CHAT.md, «Telegram и другие каналы»).
// topics.telegram_topic_id — тема форума (message_thread_id) или, в группе без тем, сообщение-заголовок темы;
// telegram_chat_id — в какой группе (после перепривязки к другой группе тема создаётся там заново);
// telegram_closed — тема форума закрыта / заголовок помечен закрытым.
// room_telegram_messages — какое сообщение Telegram соответствует сообщению чата (в обе стороны: ответы reply ↔ reply_to).
// room_messages.edited — когда сообщение правили в Telegram. Старые строки: новые колонки пустые.
export const sql = `ALTER TABLE topics ADD COLUMN telegram_topic_id INTEGER;
ALTER TABLE topics ADD COLUMN telegram_chat_id INTEGER;
ALTER TABLE topics ADD COLUMN telegram_closed INTEGER NOT NULL DEFAULT 0 CHECK (telegram_closed IN (0, 1));
CREATE INDEX topics_telegram ON topics (telegram_chat_id, telegram_topic_id) WHERE telegram_topic_id IS NOT NULL;
ALTER TABLE room_messages ADD COLUMN edited TEXT;
CREATE TABLE room_telegram_messages (
  chat_id INTEGER NOT NULL,
  tg_message_id INTEGER NOT NULL,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES room_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (chat_id, tg_message_id)
);
CREATE INDEX room_telegram_messages_msg ON room_telegram_messages (message_id, chat_id);`;
