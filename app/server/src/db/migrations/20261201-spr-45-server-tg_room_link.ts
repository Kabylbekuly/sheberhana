// Чат проекта ↔ группа Telegram (docs/TEAM-CHAT.md, этап 3): канал комнаты (одна группа — одна комната,
// код связи `/link`), люди группы — участники комнаты по telegram_user_id (приглашение `/join`, 24 часа),
// и когда незнакомцу в группе последний раз ответили «попросите владельца добавить вас».
// Время — YYYY-MM-DD HH:MM:SS. Старые участники без Telegram: новые колонки пустые.
export const sql = `CREATE TABLE room_channels (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('telegram')),
  chat_id INTEGER UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  is_forum INTEGER NOT NULL DEFAULT 0 CHECK (is_forum IN (0, 1)),
  linked_at TEXT,
  link_code TEXT UNIQUE,
  link_expires TEXT,
  UNIQUE (room_id, kind),
  CHECK ((chat_id IS NULL) = (linked_at IS NULL))
);
ALTER TABLE room_members ADD COLUMN telegram_user_id INTEGER;
ALTER TABLE room_members ADD COLUMN telegram_username TEXT;
ALTER TABLE room_members ADD COLUMN display_name TEXT;
CREATE UNIQUE INDEX room_members_telegram ON room_members (room_id, telegram_user_id) WHERE telegram_user_id IS NOT NULL;
CREATE TABLE room_invites (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK (name <> ''),
  role TEXT NOT NULL CHECK (role IN ('tester', 'analyst', 'lead', 'techlead', 'dev', 'moderator')),
  expires TEXT NOT NULL,
  used_at TEXT,
  member_id INTEGER REFERENCES room_members(id) ON DELETE SET NULL,
  created TEXT NOT NULL
);
CREATE TABLE room_telegram_strangers (
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  telegram_user_id INTEGER NOT NULL,
  replied_at TEXT NOT NULL,
  PRIMARY KEY (room_id, telegram_user_id)
);`;
