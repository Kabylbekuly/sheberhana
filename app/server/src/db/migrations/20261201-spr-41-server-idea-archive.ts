// Архив идей: хранит ключ идеи (orchestra:<id> / plan:<id>), когда и кем отправлена в архив.
// Строки чатов, оркестров, планов и задач не меняются — данные, задачи и расход остаются в базе и отчётах.
export const sql = `CREATE TABLE idea_archives (
  idea_key TEXT PRIMARY KEY CHECK (idea_key LIKE 'orchestra:%' OR idea_key LIKE 'plan:%'),
  archived_at TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  archived_by TEXT NOT NULL
);
CREATE INDEX idea_archives_at ON idea_archives (archived_at);`;
