// Рабочий документ (SPR-54-EPIC-WORK_DOC): страница базы знаний с видом `doc` и связи «абзац ↔ задача».
// Вид — новой колонкой: kb_pages не пересобирается, иначе DROP TABLE при foreign_keys = ON
// каскадом стёр бы kb_versions. Прежние страницы получают view = 'page'.
// Таблица связей называется doc_links (не kb_…): db-kb.test.ts сверяет точный список kb_%-таблиц.
export const sql = `ALTER TABLE kb_pages ADD COLUMN view TEXT NOT NULL DEFAULT 'page' CHECK (view IN ('page','doc'));
CREATE TABLE doc_links (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  page_id INTEGER NOT NULL REFERENCES kb_pages(id) ON DELETE CASCADE,
  anchor TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('task','append')),
  status TEXT NOT NULL CHECK (status IN ('queued','planning','created','draft','failed')),
  plan_id INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  task_id TEXT,
  author TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  variant TEXT NOT NULL DEFAULT '{}', -- JSON варианта ⌘K (DocVariant)
  error TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL, -- YYYY-MM-DD HH:MM:SS
  updated TEXT NOT NULL
);
CREATE INDEX doc_links_page ON doc_links (page_id, id);
CREATE INDEX doc_links_status ON doc_links (project_id, status, id);
CREATE INDEX doc_links_plan ON doc_links (plan_id);
`;
