// Чат и доска (SPR-59, этап 2 docs/REBUILD-PLAN.md): какие задачи и планы родились в каком чате и из каких сообщений.
// kind и status без CHECK — их проверяет схема в @sheberhana/shared (chat-link.ts), как chat_messages.kind.
// message_ids — JSON-массив id сообщений чата. task_id без внешнего ключа: у tasks составной ключ (project_id, id),
// и ON DELETE SET NULL обнулил бы и project_id; задача ищется по (project_id, task_id).
// Ключи MCP чата (SPR-59-SERVER-CHAT_BRIDGE): у mcp_keys проект, чат и время отзыва; у mcp_requests — чат запроса.
// Все новые колонки NULL по умолчанию — старые ключи и запросы читаются как были (глобальные, без чата).
export const sql = `CREATE TABLE chat_links (
  id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  message_ids TEXT NOT NULL DEFAULT '[]',
  excerpt TEXT NOT NULL DEFAULT '',
  request_message_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
  task_id TEXT,
  plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  card_message_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
  error TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL
);
CREATE INDEX chat_links_chat ON chat_links (chat_id, id);
CREATE INDEX chat_links_task ON chat_links (project_id, task_id);
CREATE INDEX chat_links_plan ON chat_links (plan_id);
ALTER TABLE mcp_keys ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE;
ALTER TABLE mcp_keys ADD COLUMN chat_id INTEGER REFERENCES chats(id) ON DELETE CASCADE;
ALTER TABLE mcp_keys ADD COLUMN revoked_at TEXT;
CREATE INDEX mcp_keys_chat ON mcp_keys (chat_id);
ALTER TABLE mcp_requests ADD COLUMN chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL;
CREATE INDEX mcp_requests_chat ON mcp_requests (chat_id, id);
`;
