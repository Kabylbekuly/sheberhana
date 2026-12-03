// Решения проекта (ADR): num — порядковый номер в проекте (ADR-N); scope — JSON-список путей как у задачи,
// пустой — решение на весь проект; superseded_by — num решения, которое заменило это; decided — когда принято или отклонено.
export const sql = `CREATE TABLE decisions (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  num INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'rejected', 'superseded')),
  context TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  alternatives TEXT NOT NULL DEFAULT '',
  consequences TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '[]',
  source_kind TEXT NOT NULL DEFAULT 'manual' CHECK (source_kind IN ('manual', 'question', 'plan', 'idea')),
  source_ref TEXT NOT NULL DEFAULT '',
  superseded_by INTEGER,
  author TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  decided TEXT, -- YYYY-MM-DD HH:MM:SS
  UNIQUE (project_id, num)
);
CREATE INDEX decisions_status ON decisions (project_id, status, num);
CREATE INDEX decisions_source ON decisions (project_id, source_kind, source_ref);`;
