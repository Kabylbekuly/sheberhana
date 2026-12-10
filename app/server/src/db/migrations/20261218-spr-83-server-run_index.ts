// индекс поиска по прошлым запускам и задачам: метаданные и FTS5 (текст только в FTS)
export const sql = `CREATE TABLE IF NOT EXISTS run_docs (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('run','task')),
  ref TEXT NOT NULL,
  task_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '[]',
  outcome TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  source_mtime INTEGER NOT NULL DEFAULT 0,
  UNIQUE (project_id, kind, ref)
);
CREATE VIRTUAL TABLE IF NOT EXISTS run_docs_fts USING fts5(
  title, body, files, outcome,
  tokenize = 'unicode61'
);`;
