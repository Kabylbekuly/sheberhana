// экзамен по виду работы: area у экзамена и его задач, серии экзаменов
export const sql = `ALTER TABLE exams ADD COLUMN area TEXT;
ALTER TABLE exams ADD COLUMN series_id INTEGER;
ALTER TABLE exam_items ADD COLUMN area TEXT;
CREATE TABLE IF NOT EXISTS exam_series (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  models TEXT NOT NULL DEFAULT '[]',
  areas TEXT NOT NULL DEFAULT '[]',
  size INTEGER NOT NULL,
  budget_usd REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','finished','stopped','failed')),
  reason TEXT NOT NULL DEFAULT '',
  started TEXT NOT NULL,
  finished TEXT
);
CREATE INDEX IF NOT EXISTS idx_exam_series_project ON exam_series(project_id, id);`;
