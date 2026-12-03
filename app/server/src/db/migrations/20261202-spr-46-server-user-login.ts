// Вход людей на сайт по ссылке из Telegram (SPR-46-SERVER-USER_LOGIN, docs/TEAM-CHAT.md, этап 4 «Команда»).
// user_login_codes — одноразовые коды ссылки `/login/<код>`: в базе только SHA-256 кода, срок — expires_ms
// (мс от эпохи), used — когда код обменян на сессию (повтор — отказ).
// user_sessions — сессии людей: в базе только SHA-256 секрета куки; срок скользящий — 30 дней от last_seen
// (проверяет сервер), revoked — выход или «выйти везде». Время created/last_seen/used — YYYY-MM-DD HH:MM:SS, как nowSecond().
export const sql = `CREATE TABLE user_login_codes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  expires_ms INTEGER NOT NULL,
  used TEXT
);
CREATE INDEX user_login_codes_user ON user_login_codes (user_id);
CREATE TABLE user_sessions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  revoked TEXT
);
CREATE INDEX user_sessions_user ON user_sessions (user_id);`;
