// Роли в чате проекта (SPR-60, этап 3 docs/REBUILD-PLAN.md «Роли и критика»).
// role_models — глобальная таблица «роль → модель»: на какой модели Claude отвечает роль (engine всегда claude,
// model — model_id из models с engine = 'claude'). Начальные строки — для каждой существующей роли:
// architect, cto, security, qa-lead — Opus; growth, designer, product — Fable; остальные — Sonnet.
// Роли, заведённые позже, строки не получают: сервис берёт ROLE_MODEL_DEFAULT из @sheberhana/shared.
// chat_roles — какие роли добавлены в чат: model — замена модели в этом чате (NULL — из role_models),
// engine_session_id/session_model — сессия движка роли и модель, на которой она начата,
// seen_id — последний id сообщения чата, который роль уже видела (только растёт).
export const sql = `CREATE TABLE role_models (
  role_key TEXT PRIMARY KEY REFERENCES roles(key) ON DELETE CASCADE ON UPDATE CASCADE,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  updated TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);
INSERT INTO role_models (role_key, engine, model, updated)
SELECT key, 'claude',
  CASE
    WHEN key IN ('architect', 'cto', 'security', 'qa-lead') THEN 'claude-opus-5-5'
    WHEN key IN ('growth', 'designer', 'product') THEN 'claude-fable-5-2'
    ELSE 'claude-sonnet-5-5'
  END,
  strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime')
FROM roles;
CREATE TABLE chat_roles (
  id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role_key TEXT NOT NULL REFERENCES roles(key) ON DELETE CASCADE ON UPDATE CASCADE,
  model TEXT,
  engine_session_id TEXT,
  session_model TEXT,
  seen_id INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  UNIQUE (chat_id, role_key)
);
`;
