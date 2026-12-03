// Чат проекта (SPR-58, этап 1 docs/REBUILD-PLAN.md): чаты с основной моделью проекта и их сообщения.
// Старый «Чат команды» (rooms/room_*) не трогаем — он уйдёт на этапе 5.
// kind и author без CHECK: виды проверяет схема в @sheberhana/shared (на этапах 2–3 добавятся critique и card
// без пересборки таблицы); author — owner | system | agent:<id>.
// answered_id — последний id сообщения владельца, на которое уже был ход модели (0 — ещё не было).
// engine_session_id/session_engine — сессия движка, чтобы продолжать разговор, и движок, которому она принадлежит.
// project_chat_settings.agent_id — основная модель проекта, заданная владельцем (NULL — выбирает сервис).
export const sql = `CREATE TABLE chats (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  engine_session_id TEXT,
  session_engine TEXT,
  answered_id INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL
);
CREATE INDEX chats_project ON chats (project_id, archived_at, updated);
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  role_key TEXT,
  model TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  created TEXT NOT NULL
);
CREATE INDEX chat_messages_chat ON chat_messages (chat_id, id);
CREATE TABLE project_chat_settings (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL
);
`;
