// Люди и участники проектов (docs/TEAM-CHAT.md, этап 4 «Команда»; SPR-46-SERVER-USERS).
// users — люди со своим входом; владелец — запись id = 1, имя из настройки owner_name (по умолчанию «Владелец»).
// project_members — кто из людей участник проекта и с какой ролью. Людей не удаляют: disabled = 1.
// room_members.user_id и room_invites.user_id — участник чата и приглашение ссылаются на человека.
// Уже приглашённые через Telegram (SPR-45: room_members.telegram_user_id) переносятся в users
// (один человек на telegram_user_id, имя — из участника с наименьшим id) и становятся участниками проектов
// своих комнат с ролью member. Время — YYYY-MM-DD HH:MM:SS, местное, как nowSecond().
export const sql = `CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (name <> ''),
  telegram_user_id INTEGER UNIQUE,
  telegram_username TEXT,
  created TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
);
INSERT INTO users (id, name, created) VALUES (
  1,
  COALESCE((SELECT NULLIF(TRIM(value), '') FROM settings WHERE key = 'owner_name'), 'Владелец'),
  datetime('now', 'localtime')
);
CREATE TABLE project_members (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'viewer')),
  added TEXT NOT NULL,
  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);
ALTER TABLE room_members ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX room_members_user ON room_members (user_id) WHERE user_id IS NOT NULL;
ALTER TABLE room_invites ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
INSERT INTO users (name, telegram_user_id, telegram_username, created)
SELECT m.name, m.telegram_user_id, m.telegram_username, datetime('now', 'localtime')
FROM room_members m
WHERE m.kind = 'human' AND m.telegram_user_id IS NOT NULL
  AND m.id = (SELECT MIN(m2.id) FROM room_members m2 WHERE m2.kind = 'human' AND m2.telegram_user_id = m.telegram_user_id)
ORDER BY m.id;
UPDATE room_members SET user_id = (SELECT u.id FROM users u WHERE u.telegram_user_id = room_members.telegram_user_id)
WHERE kind = 'human' AND telegram_user_id IS NOT NULL;
UPDATE room_invites SET user_id = (SELECT m.user_id FROM room_members m WHERE m.id = room_invites.member_id)
WHERE member_id IS NOT NULL;
INSERT OR IGNORE INTO project_members (project_id, user_id, role, added, added_by)
SELECT DISTINCT r.project_id, m.user_id, 'member', datetime('now', 'localtime'), 1
FROM room_members m JOIN rooms r ON r.id = m.room_id
WHERE m.user_id IS NOT NULL;`;
